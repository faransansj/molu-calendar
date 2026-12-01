import type { Wllama } from "@wllama/wllama/esm/index.js";
import { CPU_MODEL_CONTEXT, errorWithCode } from "../lib/ai/models.ts";
import type { PromptMessage } from "../lib/chat/types.ts";

const CPU_RUNTIME_PATH = "vendor/wllama/2.3.7/";
const PREFILL_BATCH = 64;
// A model reset creates a new Wllama. Remember only token IDs that actually
// reached this instance's KV; never infer them from the displayed reply.
const decodedTokens = new WeakMap<Wllama, number[]>();
declare const self: DedicatedWorkerGlobalScope & {
  MoluCpuRuntime?: { Wllama: typeof Wllama };
};

export async function loadCpuModel(
  stream: ReadableStream<Uint8Array>,
  expectedBytes: number,
) {
  const base = new URL(CPU_RUNTIME_PATH, self.location.href);
  if (!self.MoluCpuRuntime)
    self.importScripts(new URL("runtime-pthreads-v1.js", base).href);
  // An unisolated embed or single-core device can still use the same GGUF.
  // Leave scheduling headroom for Firefox's UI and nested worker messaging.
  const threads =
    self.crossOriginIsolated && typeof SharedArrayBuffer !== "undefined"
      ? Math.min(6, self.navigator.hardwareConcurrency || 1)
      : 1;
  const engine = new self.MoluCpuRuntime!.Wllama({
    "single-thread/wllama.wasm": new URL("wllama.wasm", base).href,
    ...(threads > 1 && {
      "multi-thread/wllama.wasm": new URL("multi-thread/wllama.wasm", base)
        .href,
    }),
  });
  // Blob is browser-managed; never allocate a model-sized JS array or use
  // Wllama's URL/model manager (which would persist a second copy in OPFS).
  const blob = await new Response(stream).blob();
  if (blob.size !== expectedBytes)
    throw errorWithCode("model_size_mismatch", "캐시의 모델 크기가 다릅니다.");
  try {
    await engine.loadModel([blob], {
      n_threads: threads,
      n_ctx: CPU_MODEL_CONTEXT,
      n_batch: PREFILL_BATCH,
      seed: 42,
    });
    return engine;
  } catch (error) {
    await engine.exit();
    throw error;
  }
}

export async function generateCpuReply(
  engine: Wllama,
  messages: PromptMessage[],
  maxTokens: number,
  output: (accumulated: string) => void,
  prefillProgress: (fraction: number) => void,
) {
  const previous = decodedTokens.get(engine);
  // Any failure (even a partially completed native decode) forces a cold
  // prefill next time. Publish the new sequence only after success.
  decodedTokens.delete(engine);
  // The pinned Mi:dm uses Llama 3 headers; the two smaller Qwens use ChatML.
  // Parse only our delimiters as special tokens, never user or quoted text.
  const midm =
    engine.getModelMetadata().meta["general.architecture"] === "llama";
  const start = await engine.tokenize(
    midm ? "<|start_header_id|>" : "<|im_start|>",
    true,
  );
  const end = await engine.tokenize(midm ? "<|eot_id|>" : "<|im_end|>\n", true);
  const headerEnd = midm
    ? await engine.tokenize("<|end_header_id|>\n\n", true)
    : [];
  const prompt: number[] = midm ? [engine.getBOS()] : [];
  for (const { role, content } of messages) {
    prompt.push(...start);
    if (midm) {
      prompt.push(...(await engine.tokenize(role, false)), ...headerEnd);
      prompt.push(...(await engine.tokenize(content.trim(), false)));
    } else {
      prompt.push(...(await engine.tokenize(`${role}\n${content}`, false)));
    }
    prompt.push(...end);
  }
  prompt.push(
    ...start,
    ...(await engine.tokenize(midm ? "assistant" : "assistant\n", false)),
    ...headerEnd,
  );
  if (prompt.length + maxTokens > CPU_MODEL_CONTEXT)
    throw new Error("프롬프트가 모델의 입력 예산을 초과했습니다.");

  let keep = 0;
  if (previous) {
    // Even an identical retry needs fresh logits from the final prompt token.
    const limit = Math.min(previous.length, prompt.length - 1);
    while (keep < limit && previous[keep] === prompt[keep]) keep++;
  }
  if (!keep) await engine.kvClear();
  else if (previous && keep < previous.length) await engine.kvRemove(keep, -1);
  // KV reuse doesn't restore sampler history. Wllama 2.3.7's second argument
  // accepts the complete prompt into a fresh sampler, exactly once.
  await engine.samplingInit(
    midm ? { temp: 0 } : { temp: 0.6, top_p: 0.9 },
    prompt,
  );
  // A whole persona can take minutes on one core. Report completed native
  // batches, and only compute next-token logits for the last one.
  for (let start = keep; start < prompt.length; start += PREFILL_BATCH) {
    const end = Math.min(start + PREFILL_BATCH, prompt.length);
    const last = end === prompt.length;
    const batch = !start && last ? prompt : prompt.slice(start, end);
    await engine.decode(batch, { skipLogits: !last });
    prefillProgress(end / prompt.length);
  }
  const decoder = new TextDecoder();
  let text = "";
  let tokens = 0;
  let firstSampleMs = 0;
  while (tokens < maxTokens) {
    const { token, piece } = await engine.samplingSample();
    if (engine.isTokenEOG(token) || (midm && token === end[0])) break;
    tokens++;
    if (tokens === 1) firstSampleMs = performance.now();
    // A Korean scalar may span multiple tokens. Don't display a replacement
    // character or satisfy the first-visible-token deadline for a partial byte.
    const delta = decoder.decode(piece, { stream: true });
    if (delta) {
      text += delta;
      output(text);
    }
    if (tokens < maxTokens) {
      const next = [token];
      await engine.samplingAccept(next);
      await engine.decode(next, {});
      prompt.push(token);
    }
  }
  const decodeMs = performance.now() - firstSampleMs;
  if (/\S/.test(text)) decodedTokens.set(engine, prompt);
  return {
    tokens,
    tokensPerSecond:
      tokens > 1 && decodeMs > 0 ? (1000 * (tokens - 1)) / decodeMs : undefined,
  };
}
