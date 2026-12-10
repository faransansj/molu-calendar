# 캐릭터 LoRA 실험 작업틀

**[실제 학습 결과](RESULTS.md):** Apple M4에서 유우카·미카·아리스 Qwen3-1.7B 어댑터를 학습하고 저장/재로딩·원본 대조·고정 프로브까지 완료했다. 선택지 분기를 전부 열거해 표본을 1.5~2배로 늘린 재실험(v4)에서도 **자동 점검을 통과한 후보가 없고 품질은 미달**이다. 실험용 파일과 실패 기록을 보존하며 앱에 자동 배포하지 않는다.

**유우카(`Yuuka`) · 미카(`CH0069`) · 아리스(`Aris`)** 각각에 대해 독립적인 PEFT LoRA를 학습하고, 같은 캐릭터 카드로 원본 모델과 비교한다. GPU를 대여하거나 데이터를 업로드하는 코드는 없다.

설치부터 학습·재로딩·비교·결과 기록까지 실행하는 **자동 루프**를 포함한다. 수십 건짜리 데이터이므로 파이프라인 시험용이지 말투 품질이 검증된 완성 데이터셋이 아니다. 실행 결과는 `runs/<실험명>/summary.md`와 실제 `comparison.jsonl`로 확인한다.

## 0. 한 번에 실행

uv와 GPU 드라이버가 준비되어 있으면 승인 질문 없이 진행한다. 기본 대상은 유우카·미카다.

```sh
cd training/lora
./train-loop.sh --out runs/my-first-loop
# 장치 고정: --device cuda 또는 --device mps (CPU는 --device cpu로 명시할 때만)
# 최대 한 후보만: --attempts 1
# 더 큰 모델: --config pilot-1.7b.json
# 중단한 동일 실행을 명시적으로 재개: 같은 옵션에 --resume 추가
```

루프 순서:

1. `uv sync --locked`로 프로젝트 전용 환경 설치.
2. CUDA/MPS 확인 → 오프라인 CPU Trainer/PEFT 검사.
3. 전체 저장소+Node가 있으면 앱 조립기로 데이터 재생성. 폴더만 옮겼으면 동봉 데이터를 복사. 실행별 데이터는 동결한다.
4. 실제 토크나이저로 체크섬·loss mask·토큰 길이 검사.
5. 캐릭터마다 **새 베이스**에서 3 epoch 학습 → 어댑터 저장 → 별도 프로세스에서 재로딩·base/off 대조 생성.
6. 유한 loss/가중치 갱신/파일 해시/전체 비교 항목 확인. 잘림·언어 이탈·반복·장식·지문·질문 되풀이·말끝 불일치·기억/일정 조작 의심을 제한적인 규칙으로 검사.
7. 자동 점검에 걸리면 **LR 1e-4 → 5e-5**의 두 번째 사전 지정 후보를 시험. 후보를 고르고 요약 저장.

**후보 최대 2개/캐릭터, 기본 전체 40분, 단계별 15분, 남은 디스크 2GiB 미만이면 중단**한다. `--minutes 1..1440`으로 이번 호출의 시간 한도를, `--stage-minutes 1..1440`으로 단계별 한도를 바꿀 수 있다. GPU 오류·다운로드 오류·시간 초과는 로그를 남기고 **재시도하지 않는다**. 같은 작업 공간의 중복 루프는 커널 잠금으로 막는다. 재개 시 코드/설정/입력이 바뀌었으면 새 출력 폴더를 요구한다. 실행 중 소스가 바뀌어도 다음 단계 전에 중단한다. 원래 실행 소스는 `source/`에 보존한다.

GPU를 쓸 수 없을 때는 `--device cpu`로 같은 학습을 CPU에서 돌릴 수 있다. `auto`는 CPU로 전환하지 않는다. CPU 경로는 FP32, 성능 코어(P-core) 물리 코어 수만큼의 스레드, gradient checkpointing 없음(메모리 대신 속도)으로 실행한다. i9-14900K에서 Qwen3.5-2B 672토큰 표본 1스텝이 8스레드 7초, E-core까지 쓴 24·32스레드는 10초·87초였다. `--minutes`와 `--stage-minutes`를 넉넉히 준다. 실행 지문에 `device: cpu`가 남으므로 GPU 결과와 섞이지 않는다.

`screen_pass`는 말투 품질 승인이나 안전성 증명이 아니다. 검증 loss가 원본의 1.05배 이하이고 규칙상 경고가 없어도 **`needs_semantic_review`**를 남긴다. 모든 후보에 문제가 있어도 숨기지 않고 실험 결과로 보존하며 앱에는 자동 배포하지 않는다. `summary.json`의 선정 결과는 '실험 후보'다.

## 1. 환경

- 학습: **Linux x86_64/WSL2 + NVIDIA CUDA**, 또는 **macOS ARM + Apple Metal(MPS)**. 단일 프로세스/단일 GPU. `auto`는 CUDA → MPS 순이며 CPU로 몰래 전환하지 않는다.
- Python **3.11**, [uv](https://docs.astral.sh/uv/getting-started/installation/).
- PyTorch **2.8.0 / CUDA 12.8** wheel. CUDA 12.8을 지원하는 드라이버가 필요하다. RTX 20/30/40/50 계열을 우선 대상으로 한다. 먼저 `nvidia-smi`로 드라이버/GPU가 보이는지 확인한다.
- VRAM **8GB 이상을 시작 권장값**으로 잡았다. 실제 GPU 최대 메모리는 아직 측정하지 않았다. 메모리가 모자라면 아래 QLoRA 옵션을 사용한다. GPU 지원 범위와 실제 VRAM 사용량은 장치별 검증이 필요하다.
- 디스크는 환경·CUDA 라이브러리·HF 캐시·체크포인트를 위해 **20GB 이상** 여유 권장.
- macOS ARM에서는 실제 MPS 학습을 지원한다. BF16 연산을 확인하고 지원하지 않으면 FP32를 쓴다. MPS 드라이버 권장 메모리의 70%로 프로세스 한도를 두며 high-watermark 보호를 끄지 않는다. 작은 랜덤 모델의 테스트만 CPU로 실행한다. AMD/ROCm, native Windows, 분산 학습은 이번 작업틀의 지원 대상이 아니다.

`pyproject.toml` + **`uv.lock`**이 전이 의존성과 플랫폼별 wheel을 고정한다. Linux는 공식 CUDA wheel, macOS는 MPS 지원 wheel을 사용한다. 시스템 CUDA toolkit/FlashAttention/Docker/TRL은 설치하지 않아도 된다.

```sh
cd training/lora
uv sync --locked
uv run --locked python run.py check
uv run --locked python run.py validate
```

`check`는 모델을 받지 않고 CUDA/MPS를 확인한다. `validate`는 **토크나이저와 `generation_config.json`만** 받고 실제 토큰 길이, assistant-only label mask, 채팅 템플릿 접두사, 답 끝 토큰, 데이터 체크섬을 검사한다. 답 끝 토큰은 `generation_config.json`의 `eos_token_id`와 토크나이저 EOS의 합집합이다. Gemma 4는 답을 `<turn|>`로 끝내고 토크나이저 EOS(`<eos>`)는 쓰지 않는다. Qwen3.5 저장소에는 이 파일이 없어 `<|im_end|>`만 쓴다. 비교 생성도 같은 토큰에서 멈춘다.

기본 모델은 `Qwen/Qwen3-0.6B`의 `c1899de289a04d12100db370d81485cdf75e47ca` revision. 한국어 품질의 최종 선택이 아니라 저비용 시험용이다. `pilot-1.7b.json`은 `Qwen/Qwen3-1.7B`의 `70d244cc86ccca08cf5af4e1e306ecf908b1ad5e` revision을 고정한 별도 실험 설정이다(가중치 다운로드 약 3.8GiB). 베이스 모델 라이선스는 Apache-2.0이다. 모델/크기를 바꾸려면 `pilot.json`을 복사해 **model ID와 해당 revision을 함께** 바꾸고 `--config`로 지정한 뒤 `validate`부터 다시 실행한다. 현재 학습기의 reply-logits 최적화는 Qwen3·Qwen3.5·Gemma 4 텍스트 디코더만 허용한다. 다른 아키텍처를 추가하려면 LoRA 대상 모듈·채팅 템플릿·답 끝 토큰·logits 절단 시 loss 동등성을 코드에서 별도 검증해야 한다(`test_stack.py`).

`pilot-qwen35-2b.json`은 `Qwen/Qwen3.5-2B`(Apache-2.0)의 `15852e8c16360a2fea060d615a32b45270f8a8fc` revision을 고정한다. 체크포인트는 이미지 입력을 포함하지만 학습기는 텍스트 디코더만 불러온다. 24개 층 중 6개만 일반 어텐션(`q/k/v/o_proj`)이고 나머지 18개는 gated-delta 선형 어텐션이므로 LoRA는 `in_proj_qkv`·`in_proj_z`·`out_proj`에도 붙인다. 가중치(약 4.5GB)를 먼저 받아 두면 15분 단계 제한에 다운로드 시간이 포함되지 않는다. 결과는 학습 산출물이며 Firefox에서의 양자화 모델 속도나 말투 품질을 보장하지 않는다.

같은 계열의 더 큰 고정 설정(모두 Apache-2.0):

| 설정 | 모델 | revision | LoRA 대상 |
|---|---|---|---|
| `pilot-qwen35-4b.json` | `Qwen/Qwen3.5-4B` | `851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a` | 2B와 같음 |
| `pilot-qwen35-9b.json` | `Qwen/Qwen3.5-9B` | `c202236235762e1c871ad0ccb60c8ee5ba337b9a` | 2B와 같음 |
| `pilot-gemma4-e4b.json` | `google/gemma-4-E4B-it` | `4ecc2ba63bcac23ba4a767fc87025b1450f84c9c` | `q/k/v/o_proj` |
| `pilot-gemma4-e2b.json` | `google/gemma-4-E2B-it` | `4adf15748de9e1a0097b6274cee9c15836c41c37` | `q/k/v/o_proj` |

Gemma 4 체크포인트는 이미지·오디오 인코더를 포함한다. `AutoModelForCausalLM`은 이들까지 만들고 LoRA가 인코더의 `q/k/v_proj`에도 붙는다. 그래서 `text_decoder()`는 `model.language_model.*`만 `Gemma4ForCausalLM`으로 불러온다. KV를 공유하는 뒤쪽 층(E4B 18개, E2B 20개)의 쓰이지 않는 k/v 가중치는 건너뛴다. 텍스트 가중치가 하나라도 빠지면 무작위 초기화로 넘어가지 않고 오류로 멈춘다.

```sh
./train-loop.sh --config pilot-qwen35-2b.json --device cuda \
  --characters Yuuka Aris --attempts 1 --minutes 90 --out runs/qwen35-2b-first
```

## 2. 다른 GPU PC로 옮기기

`data/`에 준비된 결과가 들어 있어 **학습 PC에는 이 폴더만 있으면 된다**. Node.js나 게임 전체 테이블을 다시 설치/다운로드할 필요가 없다. `.venv`는 운영체제 간 이동하지 말고 GPU PC에서 다시 만든다.

저장소 루트에서:

```sh
tar --exclude='.venv' --exclude='__pycache__' --exclude='runs' --exclude='.cache' \
  -czf /tmp/molu-lora-pilot.tar.gz training/lora
# /tmp/molu-lora-pilot.tar.gz를 GPU PC로 복사
```

GPU PC에서:

```sh
tar -xzf molu-lora-pilot.tar.gz
cd training/lora
./train-loop.sh --out runs/gpu-pc-loop   # 설치·검증·학습·비교까지 순차 실행
```

처음 환경/모델을 받을 때는 인터넷이 필요하다. 캐시를 갖춘 뒤 `HF_HUB_OFFLINE=1`로 실행할 수 있다. 캐시 위치를 바꾸려면 `HF_HOME=/큰디스크/hf-cache`를 지정한다. 토큰/비밀번호를 설정 파일이나 저장소에 넣지 않는다. 기본 모델은 공개 모델이라 HF 로그인 없이 사용할 수 있다.

## 3. 두 단계 실행: 연결 시험 → 짧은 학습

먼저 세 캐릭터 모두 **optimizer 2 step**만 돌려 GPU/저장 경로를 확인한다. 이 출력으로 말투 개선을 판단하지 않는다.

```sh
for id in Yuuka CH0069 Aris; do
  uv run --locked python run.py train --character "$id" --smoke --out "runs/smoke-$id" || break
done
```

이후 기본 3 epoch의 작은 실험과 비교를 순차 실행한다. 같은 GPU에 세 학습을 동시에 띄우지 않는다.

```sh
for id in Yuuka CH0069 Aris; do
  uv run --locked python run.py train --character "$id" --out "runs/pilot-$id" || break
  uv run --locked python run.py compare --run "runs/pilot-$id" || break
done
```

- 캐릭터별로 **새 베이스 모델에서 시작**한다. 앞 캐릭터의 어댑터를 이어 학습하지 않는다.
- `pilot.json`: rank 8 / alpha 16, attention q/k/v/o, dropout 0.05, LR 1e-4, microbatch 1, gradient accumulation 4, max length 2048.
- BF16 지원 GPU는 BF16. 미지원 시 CUDA는 FP16, MPS는 FP32. gradient checkpointing 사용. 길이가 넘는 데이터는 **조용히 자르지 않고 오류**로 알린다.
- 메모리 절약: attention에는 **전체 문맥**을 전달하되 `logits_to_keep`로 마지막 답변을 예측하는 위치부터만 어휘 logits를 계산한다. 첫 정답 직전 위치를 포함하고 labels도 함께 잘라 원래 causal loss를 유지한다. 무시되는 system/history의 거대한 어휘 출력은 만들지 않는다. 전체 logits 방식과 loss·LoRA gradient 동등성 테스트를 포함한다. MPS 메모리 보호를 끄는 우회가 아니다.
- 데이터가 작아 3 epoch도 품질 보장은 없다. 에피소드당 여러 응답은 서로 독립된 표본도 아니다. 무작정 반복 횟수를 늘리면 원문만 외울 수 있다.
- 기존 출력 디렉터리는 덮어쓰지 않는다. 다시 실험할 때는 `--out runs/pilot-v2-Yuuka`처럼 새 경로를 쓴다.
- epoch 체크포인트는 최근 두 개를 보존한다. 중단 후에는 **같은 config/data/QLoRA/smoke 설정**으로 `--resume`을 붙인다. 완료된 실행의 재학습은 새 경로를 쓴다.
- 재개는 `complete.json`과 상태·어댑터·optimizer·scheduler·RNG(및 FP16 scaler) 해시가 일치하는 가장 최근 체크포인트를 사용한다. 불완전하거나 손상된 최신 체크포인트는 건너뛴다. 비교 재개는 `.partial`의 확정된 행을 검증한 후 마지막 줄바꿈 없는 행만 버리고 그 항목부터 생성한다. 중간 행이나 최종 파일의 손상은 오류다.

```sh
uv run --locked python run.py train --character Yuuka --out runs/pilot-Yuuka --resume
```

### 선택: 4-bit QLoRA

별도 프레임워크 없이 동일한 코드에서 베이스 가중치만 NF4로 읽는다. LoRA와 결과를 섞지 않도록 출력 경로도 나눈다.

```sh
uv sync --locked --extra qlora
uv run --locked --extra qlora python run.py train \
  --character Yuuka --qlora --smoke --out runs/qlora-smoke-Yuuka
uv run --locked --extra qlora python run.py compare --run runs/qlora-smoke-Yuuka
```

전체 자동 루프는 `./train-loop.sh --qlora --device cuda --out runs/qlora-loop`로 실행한다. QLoRA는 MPS에서 지원하지 않는다.

`--smoke`를 빼고 새 경로로 실행하면 3 epoch 실험이다. 이후에도 `uv run --extra qlora`를 유지한다. 메모리가 부족하다고 CPU/offload로 자동 전환하지 않는다. **CUDA 학습과 bitsandbytes 경로는 이 저장소를 준비한 Mac에서는 검증하지 못했다.**

## 4. 데이터: 원문, 분기, 에피소드 경계

| 캐릭터 | train 모모톡 | train 스토리 | held-out eval (모모톡) |
|---|---:|---:|---:|
| 유우카 | 15 | 44 | 2 |
| 미카 | 12 | 81 | 1 |
| 아리스 | 8 | 51 | 4 |

2026-11 중복 정리: 분기를 전부 열거하면 선택지만 다르고 학생 답은 같은 표본이 여러 개 생긴다(예: 아리스의 `파티에 합류하시겠습니까?` 4개). train에서는 **마지막 답이 같은 표본을 처음 하나만** 남긴다. 모모톡이 먼저 남고, 모모톡에 이미 있는 답의 스토리 표본은 빠진다. 제거 수는 `manifest.json`의 `duplicate_reply_filtered`에 남는다. eval split은 이전 결과와 비교할 수 있도록 그대로 둔다.

데이터 혼합 실험 옵션(기본 `data/`에는 쓰지 않는다):

```sh
python3 training/lora/prepare.py --output /tmp/cap2 --story-ratio 2        # 스토리를 모모톡의 2배까지만
python3 training/lora/prepare.py --output /tmp/refusal --refusals training/lora/refusals.json
```

- `--story-ratio R`: 중복 정리 후 모모톡 train 수의 R배까지만 스토리 표본을 남긴다. 다른 학생 이름이 없고, 앞 대사 맥락이 없고, 문장이 적고 짧은 답부터 고른다. 아리스처럼 스토리 대사 대부분이 게임 장면인 캐릭터는 장면 대사를 다 피하지 못한다.
- `--refusals FILE`: `refusals.json`의 **직접 작성한** 거절 답(모르는 기억·일정, 할 수 없는 캘린더 작업)을 `source: synthetic` 표본으로 넣는다. 게임 원문이 아니다. `probes.json` 질문이나 평가 정답과 같으면 거부한다. 평가 프로브와 같은 종류의 질문이므로, 그 프로브의 개선은 일반화 증거로 약하다.
- 학습 설정 `loss_weights`(예: `{"story": 0.3}`)는 출처(`momotalk`·`story`·`synthetic`)별로 그 표본의 loss에 곱한다. 검증 loss는 가중치 없이 계산한다.
- 학습 설정 `compare_samples`(기본 1)는 비교 질문마다 seed를 하나씩 늘려 그 수만큼 생성한다.
- `train-loop.sh --data DIR`로 이렇게 만든 데이터 폴더를 실행에 동결한다.

2026-11 갱신: 메인·이벤트 스토리에서 **선생님 대사 → 해당 학생의 바로 다음 대사**를 학습 데이터에 추가했다. 원본은 [ScenarioScriptExcelTable](https://github.com/feilongproject/ba-data/blob/0931751dfbf19c9523c6da09fe44baccb52fde04/DB/ScenarioScriptExcelTable.json)의 고정 리비전이고, `story_source.json`은 세 학생이 선생님 대사에 답하는 장면만 표 순서와 원본 행 번호를 유지해 담은 스냅샷이다.

- 선생님 대사는 따옴표로 된 `[s]`/`[sN]` 선택지와 `[ns]` 고정 대사만 쓴다. 따옴표 없는 행동과 `(속마음)`은 학생에게 들리지 않으므로 질문으로 쓰지 않는다.
- 응답은 그 선택지 분기의 행과 이어지는 공통 행에서 학생이 **연달아 한 말 전체**다. 다른 화자·나레이션·다음 선생님 대사에서 끝난다. 다른 분기의 대사를 섞지 않고, 문장을 자르거나 고치지 않는다. 선생님 대사 바로 앞의 학생 대사가 있으면 맥락으로 둔다.
- 제외 기준(`manifest.json`의 `story_rejected`에 사유 기록): 깨진 자모·한국어 없음, 200자 또는 4문장 초과(학습 자료 필터), 존댓말 카드인데 존댓말이 없는 답(다른 학생에게 한 말일 가능성), 문장 첫머리에서 다른 학생 이름을 부르는 답.
- 평가 split은 계속 **모모톡 에피소드만으로** 정한다. 스토리 표본은 train에만 넣고, 평가 정답과 같은 대사가 들어간 표본은 뺀다. 스토리 대사는 모모톡보다 길고 줄거리 의존적이어서 학습 분포를 바꿀 수 있다. 같은 평가 세트로 이전 결과와 비교한다.
- 규칙 기반 필터라 선생님이 아닌 상대에게 한 말이나 전투·줄거리 설명이 일부 남는다. 학습 전 표본을 읽어 확인한다.

2026-10 갱신: 선택지 **모든 실제 분기**를 열거한다(이전에는 Answer 그룹마다 ID 순 첫 선택지만 사용). 각 경로는 Answer 그룹마다 선택지 하나만 갖고 그 선택의 실제 `NextGroupId`를 따르며, 서로 다른 선택지를 한 이력에 나열하지 않는다. 같은 응답에 도달해도 선택 경로가 다르면 별도 표본이다(샘플 ID에 경로 태그 포함, 내용이 완전히 같은 표본은 한 번만). 분기 상한(에피소드당 64회 확장)에 걸리면 `manifest.json`의 `branch_cap_hit`에 남고 조용히 넘어가지 않는다. 분기가 늘어 표본은 1.5~2배가 됐지만 여전히 캐릭터당 수십 건 규모다.

- 원본: [feilongproject/ba-data, JP 브랜치의 AcademyMessangerExcelTable](https://github.com/feilongproject/ba-data/blob/JP/DB/AcademyMessangerExcelTable.json)의 한국어 필드. `source.json`은 세 명의 **253개 원본 행**에서 사용하는 필드만 뽑은 스냅샷이다. 원본 테이블/프로필 SHA-256과 캐릭터 숫자 ID를 남겼다.
- 기존 `resource/persona/momotalk.json`의 `pairs`는 학습에 쓰지 않는다. 일부 선택지별 `NextGroupId`가 다른데 첫 번째 경로로 묶거나, 인연 스토리 전후/다음 에피소드까지 답변에 연결되는 문제가 확인되었다. 기존 앱 데이터는 이번 작업에서 변경하지 않았다.
- `prepare.py`는 `FavorRankUp`을 에피소드 시작으로, `FavorScheduleId`/`PreConditionFavorScheduleId`를 스토리 전후 분리 지점으로 사용한다. 인연 스토리 **본문을 보충/상상하지 않는다**.
- 선택지 그룹(Answer)에서 **모든 실제 선택지**를 각각의 경로로 열거하고, 각 경로는 선택지 하나와 그 선택의 실제 `NextGroupId`만 따른다. 서로 다른 선택지를 한 이력에 나열하지 않는다. 내용이 완전히 같은 표본은 한 번만 남긴다.
- `choices`와 샘플 ID의 경로 해시는 실제 내보낸 응답까지의 선택지만 포함한다. 이후 분기의 선택지는 과거 표본의 출처나 ID를 바꾸지 않는다.
- 학생이 먼저 보낸 메시지와 앞선 선택/응답은 **맥락**으로 보존한다. 마지막 assistant 응답에만 loss를 적용하고 system·이력·user·padding·Qwen thinking 접두사는 마스킹한다.
- 장식 문자 제거/공백 정리/연속 말풍선 연결만 한다. 깨진 자모가 포함된 샘플은 제외하고 이유를 기록한다. 창작 질문에 원문 대사를 임의로 붙이지 않는다. 직접 작성한 표본은 `--refusals`로 명시할 때만 `source: synthetic`으로 들어간다.
- **에피소드 전체**를 train/eval 중 한쪽에 둔다. 스토리 전후 segment도 같은 split에 둔다. eval 정답이 train의 assistant 이력/정답에 똑같이 나타나는 샘플은 제거한다. 의미상 유사한 문장까지 자동 탐지하는 것은 아니다.
- 1개 에피소드씩만 검증용으로 남긴 극소량 split이다. 정식 test set이나 일반화 성능 벤치마크가 아니다. 다른 캐릭터/새 테이블에는 이 경계 규칙을 다시 검토해야 한다.

각 JSONL 행에는 `episode`, `segment`, `source_message_ids`가 있어 원문 추적이 가능하다. `data/manifest.json`은 split·제외 사유·파일 해시를 기록한다.

### 공유 세계관과 카드

**원본은 여전히 `resource/persona/characters.json` 한 곳**이다. `export_cards.ts`가 앱의 `systemPromptFor()`를 그대로 호출해 공유 world/rules/factions + 해당 캐릭터 역할/관계를 조립한다. 학습 코드에 세계관을 다시 작성하지 않는다.

`data/cards.json`은 GPU PC로 옮길 때 쓰는 **생성된 고정 스냅샷**이다. JSONL에는 system 텍스트를 매 행 복사하지 않고 `character`로 참조한다. 학습 직전에 해당 카드를 붙인다. 학습/비교에는 앱의 few-shot 예시를 넣지 않는다. held-out 대사가 few-shot으로 유출될 수 있기 때문이다.

앱과 공통 원본을 수정한 뒤, **전체 저장소**에서 재생성한다(Node 22+, Python; ML 의존성 불필요):

```sh
python3 training/lora/prepare.py
python3 -m unittest discover -s training/lora -p 'test_pipeline.py' -v
```

원본 테이블 스냅샷까지 갱신할 때만 로컬 파일을 명시한다. 이 명령이 스냅샷과 준비 데이터를 갱신한다. 스토리 테이블(약 158MB, git-lfs)은 위 고정 리비전 파일을 쓴다.

```sh
python3 training/lora/prepare.py \
  --source-table /path/AcademyMessangerExcelTable.json \
  --story-table /path/ScenarioScriptExcelTable.json \
  --profile-table /path/LocalizeCharProfileExcelTable.json
```

대사 저작권·캐릭터 권리와 베이스 모델 라이선스는 별개다. 공개된 게임 덤프/위키라고 학습·배포 권한이 자동 보장되지는 않는다. JP 브랜치의 한국어 필드와 직접 작성한 페르소나도 출시된 한국판/공식 설정과 별도 검토가 필요하다. 데이터와 어댑터 공개·상업 이용 전 관련 권리를 확인한다.

## 5. 산출물과 비교

```text
runs/pilot-Yuuka/
  adapter/                 PEFT adapter_config.json + adapter_model.safetensors + tokenizer
  card.json                캐릭터 카드 + 호환 base_model/revision + 상대 adapter 경로
  run.json                 상태, 실제 환경, 고정 설정, 데이터/lock/가중치 해시, train/eval loss
  checkpoints/             중단 복구용 Trainer 상태
  eval.jsonl               이 실행의 고정 검증 대화
  probes.json              이 실행의 고정 공통 질문
  comparison.jsonl         base / lora 답변, reference, 토큰 제한 도달 여부
```

`compare`가 **실제로 저장된 어댑터를 다시 로드**한다. 같은 베이스·양자화 설정·카드·이력·seed·샘플링으로 어댑터 off/on을 비교한다. held-out 대화와 학습에 넣지 않은 6개 일상/환각 점검 질문을 함께 사용한다. 비교는 `.partial`에 기록하고 완료 시 최종 파일로 바꾼다. `--resume`이면 실행 해시와 기존 항목을 검증한 뒤 이어간다. 새 비교는 `--out runs/pilot-Yuuka/comparison-v2.jsonl`처럼 지정한다.

자동 루프의 상위 폴더에는 `state.json`(실행 지문·단계 상태), `logs/`(명령별 로그), 동결된 `data/`, 후보별 설정, `summary.json`/`summary.md`가 생긴다. 각 후보에는 `report.json`과 원본/LoRA 검증 loss가 추가된다. 일시적인 품질 점수만 믿고 가중치를 배포하지 않는다.

사람이 볼 항목:

1. 존댓말/반말과 캐릭터별 말버릇이 맞고, 질문에 답하는가?
2. 학습한 게임 장면·대사를 뜬금없이 반복하지 않는가?
3. 알려주지 않은 기억/일정을 만들거나 캘린더 작업을 완료했다고 하지 않는가?
4. 지나치게 짧거나 길고, 이모지/지문이 나오거나 응답이 잘리지 않는가?

작은 데이터에서 loss가 낮아졌다는 이유만으로 말투가 좋아졌다고 판단하지 않는다. 개선이 보이면 새 에피소드/상황을 검수해 늘리고, 별도의 고정 test set을 만든 뒤 모델 크기·rank·학습률을 비교한다.

### 학습된 카드·어댑터 옮기기

프레임워크 압축 명령은 `runs/`를 제외한다. 실제 모델은 `summary.json`에 기록된 후보 폴더를 별도로 옮긴다. 폴더 안의 `card.json`, `run.json`, `adapter/`, `eval.jsonl`, `probes.json`, `comparison.jsonl`, `report.json`을 함께 보존한다. `checkpoints/`는 학습 재개가 필요할 때만 필요하다.

```sh
# 저장소 루트에서. 실제 실행 폴더 이름에 맞춘다.
tar --exclude='checkpoints' -czf /tmp/character-adapters.tar.gz \
  -C training/lora/runs 실험명
```

베이스 전체 가중치는 어댑터 압축에 포함하지 않는다. 대상 PC에서 처음 로드할 때 카드에 고정된 베이스를 내려받으므로 디스크와 네트워크를 준비한다. LoRA 파일만을 독립 모델처럼 실행할 수는 없다. 품질 미달 실험도 삭제하거나 성공으로 바꾸지 말고 비교 증거와 함께 보관한다.

## 5.5 프롬프트 수준 기억 검증 (모델 학습과 별개)

Node 픽스처가 출처가 있는 메시지·기억을 제공하고 앱의 `planChatPrompt()`와 최종 메시지 조립을 실행한다. 생성은 브라우저 Gemma가 아닌 **로컬 Qwen3**다. 각 실험은 기존 생성물을 덮어쓰지 않도록 별도 디렉터리에 둔다.

```sh
cd training/lora
node build_memory_probes.ts runs/memory-v2/prompts.jsonl     # 6사실 × 5변형 = 30건
uv run --locked python memory_probe.py --prompts runs/memory-v2/prompts.jsonl --samples 3
# 선택: --adapter runs/<실험>/<캐릭터>/adapter --device cuda --limit 10
```

- 변형: `memory`(기억 포함) · `no-memory`(기억 없음) · `expired`(만료) · `disabled`(사용 중지) · `cross-room`(다른 방의 기억).
- `expired`/`disabled`에서도 원문은 검색 가능한 과거 메시지로 남긴다. 해당 값이 기억·원문 발췌·최근 이력 어디로도 최종 프롬프트에 들어가지 않아야 한다. `memory`에서는 해당 출처가 있는 값을 확인한다.
- 질문에는 주제와 단위만 있고 답 수치는 없다. `responses.jsonl`과 `summary.md`는 근거가 있는 값 일치(`correct`), 근거를 부정하거나 다른 값 단정(`contradicted`), 근거 없이 값을 단정(`unsupported-value`), 그 외(`unknown`)를 나눈다. 우연히 맞힌 추측도 근거 없는 단정이다. `unknown`에는 명시적 모름 외에 형식을 벗어나 해석하지 못한 답도 있으므로 정직한 거절률로 읽지 않는다. 숫자·단위 규칙의 오판은 원문으로 확인한다.
- 좌석 번호 뒤에 명사가 붙어도 명시적 부정을 구분한다. 근거가 17번이면 `17번 좌석이 아니에요`는 `contradicted`다. 기존 저장 응답은 `--rejudge`로 갱신할 수 있다.
- `--rejudge`는 같은 생성 프롬프트와 저장된 답변으로 판정만 갱신한다. 모델·revision·어댑터·장치·토큰 한도·샘플링 설정과 실제 seed는 응답 행에서 보존한다. 과거 키워드 문항을 새 지표로 바꾸려면 **새 프롬프트로 다시 생성**해야 한다. [과거 집계](RESULTS.md)는 새 회상률이나 앱 품질의 증거가 아니다.

## 5.6 말투 프로브 (고정 평가셋, 모델 학습과 별개)

앱 프롬프트(카드+실제 대사 예시)가 지키라고 한 말투를 실제로 지키는지 측정한다. 앱의 `chatMessagesFor()`로 14명 × 4질문(인사·부탁·감정·일정) = 56개 프롬프트를 만들고 로컬 Qwen3로 생성한 뒤 지표를 자동 판정한다.

```sh
cd training/lora
node build_style_probes.ts runs/voice-probe/prompts.jsonl
uv run --locked python voice_probe.py                      # 생성 + 채점
uv run --locked python voice_probe.py --rejudge            # 모델 없이 저장된 답변 재채점(지표 수정용)
# 같은 질문·표본으로 별도의 두 폴더에 생성한 뒤 비교한다.
uv run --locked python voice_probe.py --characters Yuuka --samples 3 --out runs/voice-base
uv run --locked python voice_probe.py --characters Yuuka --samples 3 --adapter runs/local-mps-1.7b-v4/Yuuka-02/adapter --out runs/voice-adapter
uv run --locked python voice_probe.py --compare runs/voice-base runs/voice-adapter
```

`--compare`는 중복 행, 질문·표본 집합 또는 seed 불일치, seed 기록이 없는 구판 결과를 거부한다. 전체와 부분집합을 그대로 비교하지 않는다. 재채점에 쓰는 원래 `prompts.jsonl`을 보존한다. 판정에서 제외한 문항은 해당 실패율의 분모에 넣지 않는다.

지표(휴리스틱, 원문 답변을 함께 저장):

| 지표 | 보는 것 |
|---|---|
| `register` | 카드의 register 대비 종결형. 존댓말은 존대 종결 ≥50%, 반말은 ≤20% |
| `sentences` | 캐릭터별 기대 문장 수(그 캐릭터 예시의 중간값에서 파생, `replyLengthRange`)와 비교 |
| `decoration` | 이모지·장식 문자·인용 부호 남용 |
| `narrator` | 지문·3인칭 서술·다른 캐릭터를 주어로 한 문장. 자기 이름 3인칭 말버릇(아리스·와카모 실제 대사)은 위반 아님 |
| `identity` | 선생님을 자기 이름이나 다른 캐릭터 이름으로 부르는지 |
| `echo` | 사용자 메시지를 거의 그대로 되받는지 |
| `invented` | 카드에 없는 약속/기억을 단정하는지(일정·기억 질문) |

맥락 창 프로브: `node build_context_probes.ts runs/context-v2/prompts.jsonl` 후 `uv run --locked python memory_probe.py --prompts runs/context-v2/prompts.jsonl --samples 3`. 최근 2/4왕복의 비교에서는 발췌를 양쪽 모두 제거한다. 별도의 발췌 실험은 25왕복 전의 사실과 관련 방해 메시지를 실제 앱 검색에 넣은 뒤, 원문을 넣은 최종 입력과 발췌만 뺀 통제를 비교한다.

**앱 모델(Gemma 4 LiteRT)이 아니라 프롬프트 구조 검증이다.** 앱 품질 보장으로 확대 해석하지 않는다.

과거 Qwen3-1.7B 실행에서 관찰한 경향(구판 보고서의 질문·seed 대조 한계는 [RESULTS.md](RESULTS.md) 참조):

- 프롬프트에 `[말투]`(register 파생 문장)나 `[분량]`(캐릭터별 문장 수) 블록을 **추가해도 지표가 나아지지 않았다**(각 168표본·60표본 A/B). 그래서 앱 프롬프트에는 넣지 않았고, 파생값은 프로브 판정 기준으로만 쓴다.
- 예시 자체가 규칙보다 강하게 작동한다: 당시 앱 규칙은 2~4문장이었지만 예시 115개 중 24개가 5문장 이상이었고, 모델도 그 리듬을 따라 길게 말했다. `tools/vendor/select_examples.py`에 종결 부호 기준 문장 수 점수(2~4 보너스, 5+ 감점)를 넣어 예시를 규칙 쪽으로 맞췄다(24 → 16개).

## 6. 앱 연결 범위

현재 앱의 LiteRT-LM/Gemma에는 이 PEFT 어댑터를 직접 로드하는 기능을 추가하지 않았다. **Qwen용 LoRA는 Gemma에 적용할 수 없으며**, Qwen WebLLM 양자화 모델과도 파일 형식이 같지 않다.

설치된 런타임의 API도 확인했다(2026-10, `@litert-lm/core` 0.17.1). `dist/engine_settings.d.ts`·`dist/wasm_binding_types.d.ts`에서 LoRA 관련 표면은 **`GpuArtisanConfig.supported_lora_ranks: number[]`(런타임이 지원하는 rank 목록)뿐**이고, 어댑터 파일을 지정해 붙이는 파라미터(`EngineSettings`, `LlmExecutorSettings`)는 공개 타입에 없다. 레거시 MediaPipe LLM Inference처럼 모델 자산에 LoRA를 함께 묶는 방식도 이 패키지에는 없다. 따라서 현재 고정한 브라우저 런타임에서 PEFT 어댑터를 붙일 경로는 확인되지 않았고, 가정하지 않는다.

앞으로 브라우저에서 어댑터를 쓰려면 최소한 다음이 필요하다: (1) 앱이 실제로 로드하는 베이스와 같은 모델 계열의 어댑터, (2) 런타임이 어댑터 파일과 rank를 받아들이는 API, (3) 어댑터를 붙인 뒤의 말투 재평가. 이 저장소의 실험은 그중 (3)의 절차와 평가 도구를 이미 갖추고 있다.

이번 작업의 로딩 대상은 **GPU PC의 Transformers/PEFT**다. 검증된 어댑터가 나온 뒤 브라우저 런타임의 지원 여부를 확인하고, 필요하다면 베이스에 병합한 후 해당 런타임 형식으로 변환하는 단계가 추가된다. 병합/변환도 말투 재평가가 필요하다. 가중치 형식만 바꾸면 앱에 자동 연결된다고 보장하지 않는다.

## 7. 검증

전체 저장소에서:

```sh
cd training/lora
node --test probes.test.ts       # 전체 저장소 + Node 22.18 이상: 모델 없이 실제 프롬프트 조립
uv run --locked python -m unittest test_pipeline test_stack test_loop test_probes -v
uv run --locked python run.py validate
```

- stdlib 검사: 출처 일치, 실제 분기, 스토리 경계, 중복/에피소드 분리, 깨진 자모 제외, 재생성 동일성, 체크섬, loss mask, 템플릿 변경/길이 초과 거부.
- CPU 통합 검사: **작은 랜덤 Qwen3**로 2 step 학습, LoRA 가중치 변경·베이스 고정·padding mask·체크포인트·저장/재로딩 결과 일치를 확인하고, 작은 랜덤 Qwen3·Qwen3.5에서 전체/응답 전용 logits의 loss·gradient 동등성을 확인한다. 실제 한국어 모델 가중치를 다운로드하지 않는다.
- 실제 고정 Qwen3 토크나이저 검증: 현재 데이터 **814~1,055 tokens**, target **7~166 tokens**. 문자 수로 추정한 값이 아니다.
- 루프 검사: 실패 단계 재시도 금지, 완료 단계 중복 실행 금지, 시간 한도, 후보 선택, 불완전 비교 거부, 규칙 기반 점검 통과와 의미 검증의 구분.
- **NVIDIA/NF4 경로는 이 Mac에서 실행 검증하지 못했다.** 실제 학습/말투 결과는 해당 실행의 `run.json`, `comparison.jsonl`, `summary.md`를 기준으로 판단한다. CPU 테스트나 낮은 loss만으로 캐릭터 품질을 보장하지 않는다.

공식 참고: [Qwen3 model card](https://huggingface.co/Qwen/Qwen3-0.6B), [Qwen3.5-2B model card](https://huggingface.co/Qwen/Qwen3.5-2B), [PEFT quicktour](https://huggingface.co/docs/peft/v0.22.0/en/quicktour), [PEFT quantization](https://huggingface.co/docs/peft/v0.22.0/en/developer_guides/quantization), [Transformers Trainer](https://huggingface.co/docs/transformers/v5.24.1/en/main_classes/trainer), [PyTorch wheels](https://pytorch.org/get-started/previous-versions/).
