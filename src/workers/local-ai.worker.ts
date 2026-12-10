import type { Wllama } from "@wllama/wllama/esm/index.js";
import {
  Engine as LiteRTEngine,
  Backend,
  getOrLoadGlobalLiteRtLm,
} from "@litert-lm/core";
import {
  MODEL_CONTEXT,
  LITERT_ASSET_PATH,
  modelById,
  errorWithCode,
  type EngineKind,
} from "../lib/ai/models.ts";
import {
  chatMessagesWithReferences,
  referenceChars,
} from "../lib/ai/persona.ts";
import { cpuRuntimeReason, inspectEnvironment } from "../lib/ai/client.ts";
import { generateCpuReply, loadCpuModel } from "./cpu-inference.ts";
import {
  inspectModelCaches,
  deleteModelCaches,
  loadModelStream,
} from "../lib/ai/model-cache.ts";
import { measurePrompt } from "../lib/chat/prompt.ts";
import {
  parseWorkerRequest,
  errorCode,
  errorMessage,
} from "../lib/ai/protocol.ts";
import type {
  AIEvent,
  EventValue,
  WorkerRequest,
  WorkerResults,
} from "../lib/ai/protocol.ts";
declare const self: DedicatedWorkerGlobalScope & {
  Module?: { locateFile(name: string): string };
};

const unversioned = !new URL(self.location.href).searchParams.has("protocol");

let engine:
  | { kind: "litert"; runtime: LiteRTEngine }
  | { kind: "wllama"; runtime: Wllama }
  | null = null;
let loaded: string | null = null;
let liteRuntime:
  Awaited<ReturnType<typeof getOrLoadGlobalLiteRtLm>> | undefined;

async function requireRuntime(kind: EngineKind) {
  if (kind === "wllama") {
    const reason = cpuRuntimeReason();
    if (reason) throw errorWithCode("wasm_unsupported", reason);
  } else {
    const runtime = (await inspectEnvironment()).engines.litert;
    if (!runtime?.supported)
      throw errorWithCode(
        "webgpu_unsupported",
        runtime?.reason ?? "WebGPU 실행 환경을 확인해 주세요.",
      );
  }
}

async function unload() {
  if (engine?.kind === "wllama") await engine.runtime.exit();
  else await engine?.runtime.delete();
  engine = null;
  loaded = null;
}

self.onmessage = async ({ data: raw }: MessageEvent<unknown>) => {
  let data: WorkerRequest;
  try {
    data = parseWorkerRequest(raw, unversioned);
  } catch (error) {
    const id = raw && typeof raw === "object" && "id" in raw ? raw.id : null;
    self.postMessage({
      id,
      done: true,
      error: { message: errorMessage(error).slice(0, 500) },
    });
    return;
  }
  const { id } = data;
  const modelId = "modelId" in data ? data.modelId : undefined;
  const emit = (event: AIEvent["event"], value: EventValue = {}) =>
    self.postMessage({ id, event, ...value });
  try {
    let result: WorkerResults[keyof WorkerResults];
    if (data.action === "cache") result = await inspectModelCaches();
    else if (data.action === "delete") {
      if (loaded === modelId) await unload();
      result = await deleteModelCaches({ modelId: data.modelId });
    } else if (data.action === "download") {
      const model = modelById(data.modelId);
      if (!model) throw new Error("지원하지 않는 모델입니다.");
      await requireRuntime(model.engine);
      const stream = await loadModelStream(model, emit, { mode: "download" });
      // The write and cache readback have finished. No engine consumes this reader.
      await stream.cancel();
      result = null;
    } else if (data.action === "load") {
      const model = modelById(modelId);
      if (!model) throw new Error("지원하지 않는 모델입니다.");
      // A missing model in chat is a preparation notice, even on a device
      // without WebGPU. Read the actual entry, not a previous settings scan.
      const cachedStream =
        data.mode === "cache-only"
          ? await loadModelStream(model, emit, { mode: "cache-only" })
          : null;
      await requireRuntime(model.engine);
      await unload();
      const started = performance.now();
      const openStream = () =>
        cachedStream ??
        loadModelStream(
          model,
          (event, value = {}) =>
            emit(
              event,
              event === "progress" &&
                typeof value.progress === "number" &&
                Number.isFinite(value.progress)
                ? { ...value, progress: 0.1 + value.progress * 0.8 }
                : value,
            ),
          { mode: data.mode },
        );
      if (model.engine === "wllama") {
        const stream = await openStream();
        emit("progress", {
          progress: 0.95,
          text: "캐시에서 CPU 모델 준비 중",
        });
        engine = {
          kind: "wllama",
          runtime: await loadCpuModel(stream, model.bytes),
        };
      } else {
        emit("progress", {
          progress: 0.02,
          text: "LiteRT-LM 실행 파일·WebGPU 초기화 중",
        });
        if (!liteRuntime) {
          const assetURL = new URL(
            `./${LITERT_ASSET_PATH.replace(/^\//, "")}`,
            self.location.href,
          ).href;
          // Emscripten otherwise locates WASM beside the Worker, not beside the imported script.
          self.Module = { locateFile: (name) => new URL(name, assetURL).href };
          liteRuntime = await getOrLoadGlobalLiteRtLm(assetURL);
        }
        await liteRuntime.setupDefaultWebGpuDevice();
        const stream = await openStream();
        emit("progress", {
          progress: 0.95,
          text: "캐시에서 GPU로 모델 준비 중",
        });
        engine = {
          kind: "litert",
          runtime: await LiteRTEngine.create({
            model: stream,
            backend: Backend.GPU_ARTISAN,
            benchmarkEnabled: true,
            mainExecutorSettings: { maxNumTokens: MODEL_CONTEXT },
          }),
        };
      }
      loaded = data.modelId;
      result = { loadMs: performance.now() - started };
    } else if (data.action === "generate") {
      if (!engine || !loaded) throw new Error("먼저 모델을 로드해 주세요.");
      const { messages, maxTokens } = data;
      // Only a built-in persona can become a system message, and its few-shot examples come from the dataset.
      // A client cannot supply its own system prompt or examples.
      const { characterId, memories = [], excerpts = [], historyDays } = data;
      const chatMessages =
        characterId === undefined
          ? messages
          : chatMessagesWithReferences(
              characterId,
              messages,
              memories,
              excerpts,
              engine.kind,
              historyDays,
              data.recall,
            );
      if (!chatMessages) throw new Error("지원하지 않는 캐릭터입니다.");
      const measurement = measurePrompt(chatMessages, engine.kind);
      if (!measurement.fits)
        throw new Error("프롬프트가 모델의 입력 예산을 초과했습니다.");
      if (characterId !== undefined) {
        emit("trace", {
          characterId,
          messageChars: messages.reduce(
            (sum, message) => sum + message.content.length,
            0,
          ),
          memories: memories.length,
          excerpts: excerpts.length,
          referenceChars: referenceChars(
            memories,
            excerpts,
            historyDays,
            engine.kind,
            data.recall ? characterId : undefined,
            messages.at(-1)?.content,
          ),
          promptChars: measurement.promptChars,
        });
      }
      const started = performance.now();
      let ttftMs: number | null = null;
      let text = "";
      let tokens: number | undefined;
      let tokensPerSecond: number | undefined;
      const output = (value: string) => {
        text = value;
        if (ttftMs === null && text.trim())
          ttftMs = performance.now() - started;
        if (text.trim()) emit("token", { text });
      };
      if (engine.kind === "wllama") {
        ({ tokens, tokensPerSecond } = await generateCpuReply(
          engine.runtime,
          chatMessages,
          maxTokens,
          output,
          (progress) =>
            emit(progress === 1 ? "started" : "progress", { progress }),
        ));
      } else {
        emit("started");
        const conversation = await engine.runtime.createConversation({
          sessionConfig: {
            maxOutputTokens: maxTokens,
            samplerParams: { seed: 42, temperature: 0.6, p: 0.9 },
          },
          preface: {
            messages: chatMessages
              .slice(0, -1)
              .map(({ role, content }) => ({ role, content })),
            extra_context: { enable_thinking: false },
          },
          prefillPrefaceOnInit: false,
        });
        try {
          const { role, content } = chatMessages.at(-1)!;
          for await (const chunk of conversation.sendMessageStreaming({
            role,
            content,
          })) {
            const delta =
              typeof chunk.content === "string"
                ? chunk.content
                : Array.isArray(chunk.content)
                  ? chunk.content
                      .filter((part) => part.type === "text")
                      .map((part) => part.text)
                      .join("")
                  : "";
            // Reasoning channels and tool calls are not visible answers or executable actions.
            if (delta) output(text + delta);
          }
          const info = await conversation.getBenchmarkInfo();
          tokens = info.lastDecodeTokenCount;
          tokensPerSecond = info.lastDecodeTokensPerSecond;
        } finally {
          await conversation.delete();
        }
      }
      if (ttftMs === null || !text.trim())
        throw errorWithCode("empty_output", "빈 답변이 생성되었습니다.");
      result = {
        text,
        ttftMs,
        tokens,
        tokensPerSecond,
        elapsedMs: performance.now() - started,
      };
    } else throw new Error("알 수 없는 실행 요청입니다.");
    self.postMessage({ id, done: true, result });
  } catch (error) {
    self.postMessage({
      id,
      done: true,
      error: {
        code: errorCode(error),
        message: errorMessage(error).slice(0, 500),
      },
    });
  }
};
