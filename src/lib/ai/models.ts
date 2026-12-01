export type EngineKind = "litert" | "wllama";
export interface ModelArtifact {
  id: string;
  engine: EngineKind;
  repository: string;
  revision: string;
}
export interface Model extends ModelArtifact {
  name: string;
  bytes: number;
  memoryMB: number;
}
export interface GPUAdapterInfoView {
  vendor?: string;
  architecture?: string;
  description?: string;
  isFallbackAdapter?: boolean;
  type?: string;
}
export interface GPUAdapterView {
  info?: GPUAdapterInfoView;
  isFallbackAdapter?: boolean;
  type?: string;
  features: ReadonlySet<string>;
  limits: Readonly<Record<string, number>>;
}
export const DEFAULT_MODEL_ID = "gemma-4-E2B-it-web";
export const CPU_MODEL_ID = "Midm-2.0-Mini-Instruct-Q4_0";
const qwen = {
  engine: "wllama",
  repository: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
  revision: "9217f5db79a29953eb74d5343926648285ec7e67",
  memoryMB: 900,
} as const;
// E4B and E2B embed the same SentencePiece ModelProto (SHA256 e594c8a9…) and the
// same text-only chat template, so src/lib/chat/prompt.ts bounds both.
export const MODELS: Model[] = [
  {
    id: DEFAULT_MODEL_ID,
    name: "Gemma 4 E2B",
    engine: "litert",
    repository: "litert-community/gemma-4-E2B-it-litert-lm",
    bytes: 2008432640,
    memoryMB: 1800,
    revision: "b3ca0d2f076785a8f4b2219ddbd2bdb99954eae1",
  },
  {
    id: "gemma-4-E4B-it-web",
    name: "Gemma 4 E4B · 캐릭터 말투 (느림)",
    engine: "litert",
    repository: "litert-community/gemma-4-E4B-it-litert-lm",
    bytes: 2969059328,
    memoryMB: 3300,
    revision: "f254b5ba6e36f7d89cc7892e268e9877bc20f0a0",
  },
  {
    id: CPU_MODEL_ID,
    name: "믿:음 2.0 Mini · 한국어 대화",
    engine: "wllama",
    repository: "mykor/Midm-2.0-Mini-Instruct-gguf",
    revision: "152690816d5f03763fa32869c651c99a6d7c300f",
    bytes: 1363825024,
    memoryMB: 2100,
  },
  {
    ...qwen,
    id: "qwen2.5-0.5b-instruct-q4_0",
    name: "Qwen2.5 0.5B · Q4_0 (빠른 CPU)",
    bytes: 428730208,
  },
  {
    ...qwen,
    id: "qwen2.5-0.5b-instruct-q4_k_m",
    name: "Qwen2.5 0.5B · Q4_K_M",
    bytes: 491400032,
  },
];
export const LITERT_ASSET_PATH = "/vendor/litert-lm/0.17.1/";
export const LITERT_CACHE = "molu/litert-model-v1";
export const ENGINE_NAMES = { litert: "LiteRT-LM", wllama: "wllama" };
export const MODEL_CATALOG_VERSION = "litert-0.17.1-wllama-2.3.7-ko-v4";
export const MODEL_CONTEXT = 4096;
export const CPU_MODEL_CONTEXT = 8192;
export function runtimeCompatibility(adapter: GPUAdapterView) {
  if (
    adapter.info?.isFallbackAdapter ??
    adapter.isFallbackAdapter ??
    (adapter.info?.type === "software" || adapter.type === "software")
  )
    return "소프트웨어 GPU 어댑터는 지원하지 않습니다. GPU 가속 브라우저에서 다시 확인해 주세요.";
  return null;
}

export const modelCardURL = (model: ModelArtifact = MODELS[0]!) =>
  `https://huggingface.co/${model.repository}`;
export const modelURL = (model: ModelArtifact) =>
  `${modelCardURL(model)}/resolve/${model.revision}/${model.id}.${model.engine === "wllama" ? "gguf" : "litertlm"}`;
export const modelById = (id: string | null | undefined) =>
  MODELS.find((model) => model.id === id);
export const errorWithCode = (code: string, message: string) =>
  Object.assign(new Error(message), { code });
