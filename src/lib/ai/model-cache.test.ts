import { describe, expect, it, vi } from "vitest";
import {
  deleteModelCaches,
  inspectModelCaches,
  loadModelStream,
} from "./model-cache.ts";
import { CPU_MODEL_ID, LITERT_CACHE, MODELS, modelURL } from "./models.ts";

const model = { ...MODELS[0]!, bytes: 4 };
const url = modelURL(model);
function cacheFixture() {
  const entries = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; headers: Headers; body?: boolean }
  >();
  const cache = {
    match: vi.fn(async (key: string) => {
      const entry = entries.get(key);
      return entry
        ? new Response(entry.body === false ? null : entry.bytes, {
            headers: entry.headers,
          })
        : undefined;
    }),
    put: vi.fn(async (key: string, response: Response) => {
      entries.set(key, {
        bytes: new Uint8Array(await response.arrayBuffer()),
        headers: response.headers,
      });
    }),
    delete: vi.fn(async (key: string | Request) =>
      entries.delete(typeof key === "string" ? key : key.url),
    ),
    keys: vi.fn(async () => [...entries.keys()].map((key) => new Request(key))),
  };
  const caches = {
    keys: async () => [LITERT_CACHE],
    open: async () => cache,
    match: (key: string, { cacheName }: { cacheName: string }) =>
      cacheName === LITERT_CACHE ? cache.match(key) : undefined,
  } as unknown as CacheStorage;
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response(new Uint8Array([1, 2, 3, 4])),
  );
  const seed = (key = url, length = model.bytes, body = true) =>
    entries.set(key, {
      bytes: new Uint8Array([1, 2, 3, 4]),
      headers: new Headers({ "Content-Length": String(length) }),
      body,
    });
  const queues = new Map<string, Promise<void>>();
  const locks = {
    request<T>(name: string, task: () => Promise<T>) {
      const result = (queues.get(name) ?? Promise.resolve()).then(task);
      queues.set(
        name,
        result.then(
          () => {},
          () => {},
        ),
      );
      return result;
    },
  };
  return {
    entries,
    cache,
    caches,
    fetch,
    seed,
    locks,
    mode: "download" as const,
  };
}
async function bytes(stream: ReadableStream<Uint8Array>) {
  return [...new Uint8Array(await new Response(stream).arrayBuffer())];
}

describe("model cache stream boundary (not GPU inference)", () => {
  it("pins the CPU artifact independently of the default Gemma file", () => {
    const cpu = MODELS.find((m) => m.id === CPU_MODEL_ID)!;
    expect(cpu).toMatchObject({
      id: CPU_MODEL_ID,
      engine: "wllama",
      bytes: 1363825024,
    });
    expect(modelURL(cpu)).toBe(
      "https://huggingface.co/mykor/Midm-2.0-Mini-Instruct-gguf/resolve/152690816d5f03763fa32869c651c99a6d7c300f/Midm-2.0-Mini-Instruct-Q4_0.gguf",
    );
    expect(url).toBe(
      "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/b3ca0d2f076785a8f4b2219ddbd2bdb99954eae1/gemma-4-E2B-it-web.litertlm",
    );
  });

  it.each(["absent", "invalid", "bodyless"])(
    "cache-only reports a typed %s miss without download, deletion or quota checks",
    async (state) => {
      const fixture = cacheFixture();
      if (state === "invalid") fixture.seed(url, 3);
      if (state === "bodyless") fixture.seed(url, model.bytes, false);
      const estimate = vi.fn();
      await expect(
        loadModelStream(model, vi.fn(), {
          ...fixture,
          mode: "cache-only",
          storage: { estimate },
        }),
      ).rejects.toMatchObject({ code: "model_not_cached" });
      expect(fixture.fetch).not.toHaveBeenCalled();
      expect(fixture.cache.delete).not.toHaveBeenCalled();
      expect(fixture.cache.put).not.toHaveBeenCalled();
      expect(estimate).not.toHaveBeenCalled();
    },
  );

  it("cache-only reads the pinned entry but never follows a stale hit to the network", async () => {
    const fixture = cacheFixture();
    fixture.seed();
    const options = { ...fixture, mode: "cache-only" as const };
    expect(await bytes(await loadModelStream(model, vi.fn(), options))).toEqual(
      [1, 2, 3, 4],
    );
    await fixture.cache.delete(url);
    await expect(
      loadModelStream(model, vi.fn(), options),
    ).rejects.toMatchObject({
      code: "model_not_cached",
    });
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("rechecks a queued download after a different tab commits the artifact", async () => {
    const fixture = cacheFixture();
    const started = Promise.withResolvers<void>();
    const download = Promise.withResolvers<Response>();
    fixture.fetch.mockImplementationOnce(() => {
      started.resolve();
      return download.promise;
    });
    const first = loadModelStream(model, vi.fn(), fixture);
    await started.promise;
    const second = loadModelStream(model, vi.fn(), fixture);
    download.resolve(new Response(new Uint8Array([1, 2, 3, 4])));
    const streams = await Promise.all([first, second]);
    expect(await Promise.all(streams.map(bytes))).toEqual([
      [1, 2, 3, 4],
      [1, 2, 3, 4],
    ]);
    expect(fixture.fetch).toHaveBeenCalledOnce();
    expect(fixture.cache.put).toHaveBeenCalledOnce();
  });

  it("deletion waits for an in-flight write even across pinned revisions", async () => {
    const fixture = cacheFixture();
    const started = Promise.withResolvers<void>();
    const download = Promise.withResolvers<Response>();
    fixture.fetch.mockImplementationOnce(() => {
      started.resolve();
      return download.promise;
    });
    const loading = loadModelStream(
      { ...model, revision: "previous" },
      vi.fn(),
      fixture,
    );
    await started.promise;
    const deleting = deleteModelCaches({ ...fixture, modelId: model.id });
    download.resolve(new Response(new Uint8Array([1, 2, 3, 4])));
    await loading;
    await deleting;
    expect(fixture.entries.size).toBe(0);
  });

  it("waits for EOF and cache commit, then reuses the identical bytes without a fetch or estimate", async () => {
    const fixture = cacheFixture();
    const { promise: commit, resolve: finish } = Promise.withResolvers<void>();
    const originalPut = fixture.cache.put.getMockImplementation()!;
    fixture.cache.put.mockImplementation(async (key, response) => {
      await commit;
      await originalPut(key, response);
    });
    const emit = vi.fn();
    let resolved = false;
    const loading = loadModelStream(model, emit, fixture).then((stream) => {
      resolved = true;
      return stream;
    });
    await vi.waitFor(() => expect(fixture.cache.put).toHaveBeenCalledOnce());
    expect(resolved).toBe(false);
    expect(fixture.entries.has(url)).toBe(false);
    finish();
    expect(await bytes(await loading)).toEqual([1, 2, 3, 4]);
    expect(emit).toHaveBeenCalledWith("progress", {
      progress: 1,
      text: "모델 저장을 마무리하고 있어요",
    });
    fixture.fetch.mockClear();
    const estimate = vi.fn(async () => ({ quota: 1, usage: 1 }));
    expect(
      await bytes(
        await loadModelStream(model, emit, {
          ...fixture,
          storage: { estimate },
        }),
      ),
    ).toEqual([1, 2, 3, 4]);
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(estimate).not.toHaveBeenCalled();
  });

  it.each([3, 5])(
    "rejects %i downloaded bytes instead of publishing an incomplete model",
    async (size) => {
      const fixture = cacheFixture();
      fixture.fetch.mockResolvedValue(new Response(new Uint8Array(size)));
      await expect(
        loadModelStream(model, () => {}, fixture),
      ).rejects.toMatchObject({ code: "model_size_mismatch" });
      expect(fixture.entries.has(url)).toBe(false);
    },
  );

  it("preserves an original reader failure even when put reports a different exception", async () => {
    const fixture = cacheFixture();
    const cause = new Error("connection reset during read");
    let reads = 0;
    fixture.fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2]));
            else controller.error(cause);
          },
        }),
      ),
    );
    fixture.cache.put.mockImplementation(async (_key, response) => {
      try {
        await response.arrayBuffer();
      } catch {
        throw new TypeError("Cache.put network error");
      }
    });
    await expect(
      loadModelStream(model, () => {}, fixture),
    ).rejects.toMatchObject({ code: "download_failed", cause });
    expect(fixture.entries.has(url)).toBe(false);
  });

  it.each([
    [new DOMException("quota", "QuotaExceededError"), "storage_low"],
    [new TypeError("Cache.put network error"), "cache_write_failed"],
  ])(
    "classifies put failure %s independently of bytes received",
    async (cause, code) => {
      const fixture = cacheFixture();
      const cancelled = vi.fn();
      fixture.fetch.mockResolvedValue(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel: cancelled,
          }),
        ),
      );
      fixture.cache.put.mockImplementation(async (key, response) => {
        // A valid entry from another writer is not a partial put. Rejection
        // doesn't publish the failing response or grant ownership of this key.
        fixture.seed(key);
        const sink = response.body!.getReader();
        await sink.read();
        const pendingRead = sink.read();
        await Promise.resolve();
        await sink.cancel(cause);
        await pendingRead;
        throw cause;
      });
      await expect(
        loadModelStream(model, () => {}, fixture),
      ).rejects.toMatchObject({ code, cause });
      expect(cancelled).toHaveBeenCalled();
      expect(fixture.entries.has(url)).toBe(true);
      expect(fixture.cache.delete).not.toHaveBeenCalled();
    },
  );

  it.each([
    new Error("offline"),
    new Response(null, { status: 503 }),
    new Response(null),
  ])(
    "classifies fetch rejection, HTTP failure and missing body",
    async (result) => {
      const fixture = cacheFixture();
      if (result instanceof Error) fixture.fetch.mockRejectedValue(result);
      else fixture.fetch.mockResolvedValue(result);
      await expect(
        loadModelStream(model, () => {}, fixture),
      ).rejects.toMatchObject({
        code: "download_failed",
        cause: expect.any(Error),
      });
      expect(fixture.entries.has(url)).toBe(false);
    },
  );

  it("rejects insufficient origin quota before fetching, but proceeds when estimation fails", async () => {
    const fixture = cacheFixture();
    const estimate = vi.fn(async () => ({
      quota: 512 * 1024 * 1024 + model.bytes - 1,
      usage: 0,
    }));
    await expect(
      loadModelStream(model, () => {}, { ...fixture, storage: { estimate } }),
    ).rejects.toMatchObject({ code: "storage_low" });
    expect(fixture.fetch).not.toHaveBeenCalled();
    estimate.mockRejectedValue(new Error("private storage estimate"));
    expect(
      await bytes(
        await loadModelStream(model, () => {}, {
          ...fixture,
          storage: { estimate },
        }),
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it.each([0, 3])("replaces invalid cached length %i", async (length) => {
    const fixture = cacheFixture();
    fixture.seed(url, length);
    expect(
      await bytes(await loadModelStream(model, () => {}, fixture)),
    ).toEqual([1, 2, 3, 4]);
    expect(fixture.cache.delete).toHaveBeenCalledWith(url);
    expect(fixture.fetch).toHaveBeenCalledOnce();
  });

  it("inspects only matching metadata with a body and never mutates entries", async () => {
    const fixture = cacheFixture();
    fixture.seed(url, 3);
    const empty = Object.fromEntries(MODELS.map(({ id }) => [id, 0]));
    expect(await inspectModelCaches(fixture)).toEqual({
      counts: empty,
      bytes: empty,
    });
    fixture.seed(url, MODELS[0]!.bytes, false);
    expect((await inspectModelCaches(fixture)).counts[model.id]).toBe(0);
    fixture.seed(url, MODELS[0]!.bytes);
    expect(await inspectModelCaches(fixture)).toEqual({
      counts: { ...empty, [model.id]: 1 },
      bytes: { ...empty, [model.id]: MODELS[0]!.bytes },
    });
    expect(fixture.cache.delete).not.toHaveBeenCalled();
  });

  it.each(MODELS)(
    "deletes revisions of $id without disturbing the other models",
    async (selected) => {
      const fixture = cacheFixture();
      const others = MODELS.filter((item) => item.id !== selected.id);
      const selectedURL = modelURL(selected);
      const unrelated = [
        ...others.flatMap((item) => [
          modelURL(item),
          modelURL({ ...item, revision: "old" }),
        ]),
        modelURL({ ...selected, id: "other-model" }),
        modelURL({ ...selected, repository: "other-owner/other-repository" }),
        selectedURL.replace("huggingface.co", "example.com"),
        selectedURL.replace("/resolve/", "/other/"),
        `${selectedURL}/extra`,
        `${selectedURL}.backup`,
      ];
      fixture.seed(selectedURL, selected.bytes);
      fixture.seed(modelURL({ ...selected, revision: "old" }), selected.bytes);
      for (const key of unrelated) fixture.seed(key, 1);
      for (const item of others) fixture.seed(modelURL(item), item.bytes);
      const counts = Object.fromEntries(MODELS.map(({ id }) => [id, 1]));
      const bytes = Object.fromEntries(MODELS.map((m) => [m.id, m.bytes]));
      expect(await inspectModelCaches(fixture)).toEqual({
        counts,
        bytes,
      });
      const request = vi.spyOn(fixture.locks, "request");
      expect(
        await deleteModelCaches({ ...fixture, modelId: selected.id }),
      ).toEqual({
        counts: { ...counts, [selected.id]: 0 },
        bytes: { ...bytes, [selected.id]: 0 },
      });
      expect(request).toHaveBeenCalledWith(
        `${LITERT_CACHE}:${selected.id}`,
        expect.any(Function),
      );
      expect([...fixture.entries.keys()]).toEqual(unrelated);
    },
  );
});
