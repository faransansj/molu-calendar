"""Offline CPU integration: tiny RANDOM Qwen3, real Trainer/PEFT, save/reload.

This verifies wiring, NOT Korean quality or CUDA/bitsandbytes. No model download.
"""
from copy import deepcopy
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import torch
from peft import PeftModel
from tokenizers import Tokenizer, models
from transformers import (Gemma4ForCausalLM, Gemma4TextConfig, PreTrainedTokenizerFast, Qwen3_5ForCausalLM,
                          Qwen3_5TextConfig, Qwen3Config, Qwen3ForCausalLM, set_seed)

from run import HERE, add_lora, latest_complete_checkpoint, load_model, read_json, reply_loss_inputs, trainer_for


class StackTest(unittest.TestCase):
    def test_no_gpu_fails_before_model_download(self):
        with patch('torch.cuda.is_available', return_value=False), \
                patch('transformers.AutoModelForCausalLM.from_pretrained') as download:
            with self.assertRaisesRegex(RuntimeError, 'cuda GPU not found'):
                load_model(read_json(HERE / 'pilot.json'), device='cuda')
            download.assert_not_called()

    def test_reply_logits_preserve_loss_and_gradients(self):
        torch.set_num_threads(1)
        shared = dict(vocab_size=8, hidden_size=16, intermediate_size=32, num_attention_heads=2,
                      num_key_value_heads=1, head_dim=8, max_position_embeddings=64,
                      tie_word_embeddings=True, pad_token_id=1)
        # Qwen3.5 mixes gated-delta linear attention with full attention; LoRA covers both kinds.
        # Gemma 4 adds per-layer input embeddings, sliding-window layers and logit soft-capping.
        cases = {
            'Qwen3': (lambda: Qwen3ForCausalLM(Qwen3Config(num_hidden_layers=1, **shared)), 'pilot.json'),
            'Qwen3.5': (lambda: Qwen3_5ForCausalLM(Qwen3_5TextConfig(
                num_hidden_layers=2, layer_types=['linear_attention', 'full_attention'],
                linear_num_key_heads=2, linear_num_value_heads=2, linear_key_head_dim=8,
                linear_value_head_dim=8, linear_conv_kernel_dim=4, **shared)), 'pilot-qwen35-2b.json'),
            'Gemma4': (lambda: Gemma4ForCausalLM(Gemma4TextConfig(
                num_hidden_layers=2, layer_types=['sliding_attention', 'full_attention'], sliding_window=3,
                vocab_size_per_layer_input=8, hidden_size_per_layer_input=4, final_logit_softcapping=30.0,
                **shared)), 'pilot-gemma4-e4b.json'),
        }
        for label, (build, pilot) in cases.items():
            with self.subTest(label):
                set_seed(42)
                config = {**read_json(HERE / pilot), 'lora_r': 2, 'lora_alpha': 4, 'lora_dropout': 0}
                self.assert_reply_logits_match(add_lora(build(), config))

    def assert_reply_logits_match(self, model):
        with torch.no_grad():
            for name, p in model.named_parameters():
                if 'lora_B' in name:
                    p.normal_(std=0.01)
        inputs = {'input_ids': torch.tensor([[3, 4, 5, 6, 7, 2], [3, 4, 5, 6, 2, 1]]),
                  'attention_mask': torch.tensor([[1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 0]]),
                  'labels': torch.tensor([[-100, -100, -100, 6, 7, 2], [-100, -100, -100, -100, 2, -100]])}
        trimmed = reply_loss_inputs(inputs)
        self.assertEqual(trimmed['logits_to_keep'], 4)
        self.assertIs(trimmed['input_ids'], inputs['input_ids'])
        self.assertEqual(inputs['labels'].shape[1], 6)
        for normalization in (None, torch.tensor(9)):
            model.zero_grad()
            full = model(**inputs, num_items_in_batch=normalization).loss
            full.backward()
            gradients = {name: p.grad.clone() for name, p in model.named_parameters() if p.requires_grad}
            model.zero_grad()
            cropped = model(**trimmed, num_items_in_batch=normalization).loss
            cropped.backward()
            torch.testing.assert_close(cropped, full, rtol=1e-5, atol=1e-6)
            for name, p in model.named_parameters():
                if p.requires_grad:
                    torch.testing.assert_close(p.grad, gradients[name], rtol=1e-5, atol=1e-6)
        with self.assertRaisesRegex(ValueError, 'No supervised'):
            reply_loss_inputs({**inputs, 'labels': torch.full_like(inputs['labels'], -100)})

    def test_train_mask_pad_save_reload(self):
        torch.set_num_threads(1)
        set_seed(42)
        tokenizer = PreTrainedTokenizerFast(tokenizer_object=Tokenizer(models.WordLevel(
            {'[UNK]': 0, '[PAD]': 1, '[EOS]': 2, 'a': 3, 'b': 4, 'c': 5}, unk_token='[UNK]')),
            unk_token='[UNK]', pad_token='[PAD]', eos_token='[EOS]')
        architecture = Qwen3Config(vocab_size=6, hidden_size=16, intermediate_size=32,
                                  num_hidden_layers=1, num_attention_heads=2, num_key_value_heads=1,
                                  head_dim=8, max_position_embeddings=64, tie_word_embeddings=True,
                                  pad_token_id=1, eos_token_id=2)
        base = Qwen3ForCausalLM(architecture)
        initial = deepcopy(base.state_dict())
        config = {**read_json(HERE / 'pilot.json'), 'epochs': 1, 'gradient_accumulation_steps': 1,
                  'lora_r': 2, 'lora_alpha': 4, 'lora_dropout': 0, 'learning_rate': 0.001}
        model = add_lora(base, config)
        rows = [
            {'input_ids': [3, 4, 2], 'attention_mask': [1, 1, 1], 'labels': [-100, 4, 2]},
            {'input_ids': [3, 5, 4, 2], 'attention_mask': [1, 1, 1, 1], 'labels': [-100, -100, 4, 2]},
        ]
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp)
            trainer = trainer_for(model, tokenizer, rows, rows, config, output / 'checkpoints', max_steps=2, use_cpu=True)
            padded = trainer.data_collator(deepcopy(rows))
            self.assertEqual(padded['labels'][0].tolist(), [-100, 4, 2, -100])
            # A per-source weight must survive the Trainer's dataloader and scale that sample's loss.
            weighted = trainer_for(model, tokenizer, [{**rows[0], 'loss_weight': 0.25}], rows, config,
                                   output / 'weighted', max_steps=1, use_cpu=True)
            batch = next(iter(weighted.get_train_dataloader()))
            self.assertEqual(batch['loss_weight'].tolist(), [0.25])
            plain = {k: v for k, v in batch.items() if k != 'loss_weight'}
            torch.testing.assert_close(weighted.compute_loss(model, dict(batch)),
                                       weighted.compute_loss(model, plain) * 0.25)
            trainer.train()
            self.assertTrue(any(torch.count_nonzero(p).item() for name, p in model.named_parameters() if 'lora_B' in name))
            for name, value in model.get_base_model().state_dict().items():
                if 'lora_' not in name:
                    torch.testing.assert_close(value, initial[name.replace('.base_layer', '')], rtol=0, atol=0)
            model.save_pretrained(output / 'adapter', safe_serialization=True)
            fresh = Qwen3ForCausalLM(architecture)
            fresh.load_state_dict(initial)
            restored = PeftModel.from_pretrained(fresh, output / 'adapter')
            model.eval()
            restored.eval()
            inputs = torch.tensor([[3, 4, 2]])
            with torch.inference_mode():
                expected = model(inputs).logits
                torch.testing.assert_close(restored(inputs).logits, expected)
                with restored.disable_adapter():
                    baseline = restored(inputs).logits
                self.assertGreater((baseline - expected).abs().max().item(), 0)
            checkpoints = output / 'checkpoints'
            interrupted = checkpoints / 'checkpoint-3'
            interrupted.mkdir()
            (interrupted / 'trainer_state.json').write_text('{"global_step":3}')
            checkpoint = latest_complete_checkpoint(checkpoints)
            self.assertEqual(checkpoint, checkpoints / 'checkpoint-2')

            # A real Trainer can restore the selected adapter and optimizer and finish another step.
            next_base = Qwen3ForCausalLM(architecture)
            next_base.load_state_dict(initial)
            resumed = trainer_for(add_lora(next_base, config), tokenizer, rows, rows, config,
                                  checkpoints, max_steps=3, use_cpu=True)
            resumed.train(resume_from_checkpoint=str(checkpoint))
            saved_history = read_json(checkpoint / 'trainer_state.json')['log_history']
            self.assertTrue(saved_history)
            self.assertEqual(resumed.state.log_history[:len(saved_history)], saved_history)
            self.assertEqual(latest_complete_checkpoint(checkpoints), interrupted)


if __name__ == '__main__':
    unittest.main()
