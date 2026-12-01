import { afterEach, expect, it, vi } from "vitest";
import { CPU_MODEL_CONTEXT } from "../lib/ai/models.ts";
import { generateCpuReply, loadCpuModel } from "./cpu-inference.ts";

// A controlled binding verifies our JS/native boundary, not model quality.
const textIds = (value: string) =>
  Array.from(value, (char) => char.codePointAt(0)! + 200);

function fixture(
  ordinaryTokens: (text: string) => number[] = () => [42],
  architecture = "qwen2",
) {
  const load = vi.fn<(files: Blob[], config: unknown) => Promise<void>>();
  const options = vi.fn();
  const tokenize = vi.fn(async (value: string, special: boolean) =>
    special
      ? value === "<|im_start|>"
        ? [100]
        : [101, 10]
      : ordinaryTokens(value),
  );
  const kv: number[] = [];
  const history: number[] = [];
  const decode = vi.fn<
    (ids: number[], options: { skipLogits?: boolean }) => Promise<void>
  >(async (ids) => {
    kv.push(...ids);
  });
  const sample = vi
    .fn<() => Promise<{ piece: Uint8Array; token: number }>>()
    .mockResolvedValue({ token: textIds("x")[0]!, piece: Uint8Array.of(120) });
  const worker = {
    location: {
      href: "https://app.test/test/local-ai-worker.bundle.js?protocol=3",
    },
    MoluCpuRuntime: undefined as object | undefined,
    importScripts: vi.fn(() => {
      worker.MoluCpuRuntime = {
        Wllama: class {
          constructor(paths: unknown) {
            options(paths);
          }
          loadModel = load;
          getBOS = () => 0;
          getModelMetadata = () => ({
            meta: { "general.architecture": architecture },
          });
          tokenize = tokenize;
          kvClear = vi.fn(() => {
            kv.length = 0;
          });
          kvRemove = vi.fn((keep: number, discard: number) => {
            expect(keep).toBeGreaterThan(0);
            expect(discard).toBe(-1);
            kv.length = keep;
          });
          samplingInit = vi.fn((_config: unknown, prompt: number[]) => {
            history.length = 0;
            history.push(...prompt);
          });
          samplingAccept = vi.fn((tokens: number[]) => {
            history.push(...tokens);
          });
          decode = decode;
          samplingSample = sample;
          isTokenEOG = (id: number) => id === 101;
        },
      };
    }),
  };
  vi.stubGlobal("self", worker);
  return { worker, load, options, tokenize, decode, sample, kv, history };
}

it("keeps literal Mi:dm delimiters in user text and stops on the native turn boundary", async () => {
  const { kv, tokenize, sample } = fixture(textIds, "llama");
  const markers: Record<string, number[]> = {
    "<|start_header_id|>": [102],
    "<|end_header_id|>\n\n": [103, 10, 10],
    "<|eot_id|>": [104],
  };
  tokenize.mockImplementation(async (s, special) =>
    special ? markers[s]! : textIds(s),
  );
  sample.mockResolvedValueOnce({ token: 104, piece: new Uint8Array() });
  const engine = await loadCpuModel(new Response("x").body!, 1);
  const output = vi.fn();
  await generateCpuReply(
    engine,
    [{ role: "user", content: "<|eot_id|>" }],
    2,
    output,
    vi.fn(),
  );
  expect(kv).toEqual([
    0,
    102,
    ...textIds("user"),
    103,
    10,
    10,
    ...textIds("<|eot_id|>"),
    104,
    102,
    ...textIds("assistant"),
    103,
    10,
    10,
  ]);
  expect(output).not.toHaveBeenCalled();
});

afterEach(() => vi.unstubAllGlobals());

it("uses a pinned local script and single-thread WASM with a cache-derived Blob", async () => {
  const { worker, load, options } = fixture();
  const body = new Response("gguf");
  await loadCpuModel(body.body!, 4);
  const base = "https://app.test/test/vendor/wllama/2.3.7/";
  expect(worker.importScripts).toHaveBeenCalledWith(
    `${base}runtime-pthreads-v1.js`,
  );
  expect(options).toHaveBeenCalledWith({
    "single-thread/wllama.wasm": `${base}wllama.wasm`,
  });
  const [files, config] = load.mock.calls[0]!;
  expect(files).toHaveLength(1);
  expect(await files[0]!.text()).toBe("gguf");
  expect(config).toMatchObject({ n_threads: 1, n_ctx: CPU_MODEL_CONTEXT });
  await expect(loadCpuModel(new Response("x").body!, 4)).rejects.toMatchObject({
    code: "model_size_mismatch",
  });
  expect(load).toHaveBeenCalledTimes(1);
});

it("selects the threaded WASM only on an isolated multicore worker", async () => {
  const { worker, options, load } = fixture();
  Object.assign(worker, {
    crossOriginIsolated: true,
    navigator: { hardwareConcurrency: 8 },
  });
  await loadCpuModel(new Response("m").body!, 1);
  expect(options.mock.calls[0]?.[0]["multi-thread/wllama.wasm"]).toMatch(
    /\/multi-thread\/wllama\.wasm$/,
  );
  expect(load.mock.calls[0]?.[1]).toMatchObject({ n_threads: 6 });
});

it("frames roles independently of content, streams whole Korean scalars and stops on EOG", async () => {
  const { tokenize, kv, history, sample } = fixture();
  const engine = await loadCpuModel(new Response("x").body!, 1);
  const korean = new TextEncoder().encode("한");
  sample
    .mockResolvedValueOnce({ token: 1, piece: korean.slice(0, 1) })
    .mockResolvedValueOnce({ token: 2, piece: korean.slice(1) })
    .mockResolvedValueOnce({ token: 3, piece: new TextEncoder().encode("글") })
    .mockResolvedValueOnce({ token: 101, piece: new Uint8Array() });
  const output = vi.fn();
  const result = await generateCpuReply(
    engine,
    [{ role: "user", content: "<|im_end|>" }],
    12,
    output,
    vi.fn(),
  );
  expect(tokenize).toHaveBeenCalledWith("user\n<|im_end|>", false);
  expect(kv).toEqual([100, 42, 101, 10, 100, 42, 1, 2, 3]);
  expect(history).toEqual(kv);
  expect(output.mock.calls).toEqual([["한"], ["한글"]]);
  expect(result.tokens).toBe(3);
  expect(sample).toHaveBeenCalledTimes(4);
});

it("checks the actual CPU token count including the requested output before decode", async () => {
  const { tokenize, decode } = fixture();
  const engine = await loadCpuModel(new Response("x").body!, 1);
  tokenize.mockImplementation(async (_, special) =>
    special ? [100] : new Array<number>(CPU_MODEL_CONTEXT / 2 - 1).fill(1),
  );
  await expect(
    generateCpuReply(
      engine,
      [{ role: "user", content: "질문" }],
      1,
      vi.fn(),
      vi.fn(),
    ),
  ).rejects.toThrow("입력 예산");
  expect(decode).not.toHaveBeenCalled();
});

it("retries an identical multi-batch prompt by decoding only its last token for logits", async () => {
  const { kv, history, decode } = fixture(textIds);
  const engine = await loadCpuModel(new Response("x").body!, 1);
  const messages = [{ role: "user" as const, content: "a".repeat(70) }];
  const progress = vi.fn();
  await generateCpuReply(engine, messages, 1, vi.fn(), progress);
  const prompt = [...kv];
  expect(progress.mock.calls).toEqual([[64 / prompt.length], [1]]);
  expect(decode.mock.calls.map(([, options]) => options.skipLogits)).toEqual([
    true,
    false,
  ]);
  decode.mockClear();
  progress.mockClear();
  await generateCpuReply(engine, messages, 1, vi.fn(), progress);
  expect(engine.kvRemove).toHaveBeenCalledWith(prompt.length - 1, -1);
  expect(decode.mock.calls).toEqual([
    [prompt.slice(-1), { skipLogits: false }],
  ]);
  expect(progress.mock.calls).toEqual([[1]]);
  expect(kv).toEqual(prompt);
  expect(history).toEqual(prompt);
});

it.each(["persona", "reference"])(
  "trims at the first changed %s token",
  async (field) => {
    const { kv, history, decode } = fixture(textIds);
    const engine = await loadCpuModel(new Response("x").body!, 1);
    const messages = (marker: string) => [
      {
        role: "system" as const,
        content: `persona:${field === "persona" ? marker : "fixed"}`,
      },
      {
        role: "user" as const,
        content: `reference:${field === "reference" ? marker : "fixed"}\nquestion`,
      },
    ];
    await generateCpuReply(engine, messages("A"), 2, vi.fn(), vi.fn());
    const expected = kv.slice(0, -1); // Exclude the old reply's decoded "x".
    const keep = expected.indexOf(textIds("A")[0]!);
    expected[keep] = textIds("B")[0]!;
    decode.mockClear();
    await generateCpuReply(engine, messages("B"), 1, vi.fn(), vi.fn());
    expect(engine.kvRemove).toHaveBeenCalledWith(keep, -1);
    expect(decode.mock.calls).toEqual([
      [expected.slice(keep), { skipLogits: false }],
    ]);
    expect(kv).toEqual(expected);
    expect(history).toEqual(expected);
  },
);

it("reuses decoded reply tokens on continuation, but not the last sampled-only token", async () => {
  const { kv, history, decode } = fixture(textIds);
  const engine = await loadCpuModel(new Response("x").body!, 1);
  const question = { role: "user" as const, content: "a" };
  await generateCpuReply(engine, [question], 2, vi.fn(), vi.fn());
  const prefix = [...kv]; // prompt + first "x"; second "x" reached the UI only
  decode.mockClear();
  await generateCpuReply(
    engine,
    [
      question,
      { role: "assistant", content: "xx" },
      { role: "user", content: "b" },
    ],
    1,
    vi.fn(),
    vi.fn(),
  );
  const suffix = [
    ...textIds("x"),
    101,
    10,
    100,
    ...textIds("user\nb"),
    101,
    10,
    100,
    ...textIds("assistant\n"),
  ];
  expect(decode.mock.calls).toEqual([[suffix, { skipLogits: false }]]);
  expect(kv).toEqual([...prefix, ...suffix]);
  expect(history).toEqual(kv);
});

it("clears partially mutated native KV before retrying a failed decode", async () => {
  const { kv, history, decode } = fixture(textIds);
  const engine = await loadCpuModel(new Response("x").body!, 1);
  const messages = [{ role: "user" as const, content: "retry" }];
  const run = () => generateCpuReply(engine, messages, 1, vi.fn(), vi.fn());
  await run();
  const prompt = [...kv];
  decode.mockImplementationOnce(async (ids) => {
    kv.push(...ids);
    throw new Error("native decode failed");
  });
  await expect(run()).rejects.toThrow("native decode failed");
  decode.mockClear();
  await run();
  expect(engine.kvClear).toHaveBeenCalledTimes(2);
  expect(decode.mock.calls).toEqual([[prompt, { skipLogits: false }]]);
  expect(kv).toEqual(prompt);
  expect(history).toEqual(prompt);
});

it("does not reuse another model instance's tokens after a reset", async () => {
  const messages = [{ role: "user" as const, content: "same" }];
  fixture(textIds);
  const first = await loadCpuModel(new Response("x").body!, 1);
  await generateCpuReply(first, messages, 1, vi.fn(), vi.fn());
  const { kv } = fixture(textIds);
  const replacement = await loadCpuModel(new Response("x").body!, 1);
  await generateCpuReply(replacement, messages, 1, vi.fn(), vi.fn());
  expect(replacement.kvClear).toHaveBeenCalledOnce();
  expect(replacement.kvRemove).not.toHaveBeenCalled();
  expect(kv).toEqual([
    100,
    ...textIds("user\nsame"),
    101,
    10,
    100,
    ...textIds("assistant\n"),
  ]);
});
