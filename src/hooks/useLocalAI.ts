import { useCallback, useEffect, useState } from "react";
import { inspectModelCaches } from "../lib/ai/model-cache.ts";
import { modelById } from "../lib/ai/models.ts";
import { errorCode } from "../lib/ai/protocol.ts";
import type { AIEvent, LoadMode } from "../lib/ai/protocol.ts";
import { localAISession } from "../lib/ai/session.ts";

// Loading outlives the settings view, so its progress lives beside the session.
let progress: number | null = null;
let cached: boolean | null = null;
let cacheWriteFailed = false;
let cacheScan = 0;

async function scanCache() {
  const scanId = ++cacheScan;
  try {
    const scan = await inspectModelCaches();
    if (scanId !== cacheScan) return;
    cached = (scan.counts[localAISession.modelId] ?? 0) > 0;
  } catch {
    if (scanId !== cacheScan) return;
    cached = null;
  }
  localAISession.notify();
}

function snapshot() {
  return {
    model: modelById(localAISession.modelId)!,
    ready: localAISession.ready,
    busy: localAISession.busy,
    loading: progress !== null,
    progress: progress ?? 0,
    notice: localAISession.notice,
    cached,
    cacheWriteFailed,
  };
}

export function useLocalAI() {
  const [state, setState] = useState(snapshot);
  useEffect(() => {
    const changed = () => setState(snapshot());
    localAISession.addEventListener("change", changed);
    if (cached === null) void scanCache();
    return () => localAISession.removeEventListener("change", changed);
  }, []);

  const prepare = useCallback(
    (mode: LoadMode, signal?: AbortSignal) =>
      localAISession.run(
        mode === "download" ? "settings" : "momotalk",
        async (client) => {
          progress = 0;
          if (mode === "download") cacheWriteFailed = false;
          localAISession.notify();
          try {
            const modelId = localAISession.modelId;
            const onEvent = (event: AIEvent) => {
              if (Number.isFinite(event.progress))
                progress = Math.max(progress ?? 0, event.progress!);
              if (event.text) localAISession.notice = event.text;
              localAISession.notify();
            };
            if (mode === "download") {
              await client.request("download", { modelId }, { onEvent });
              if (modelById(modelId)?.engine === "litert" && !navigator.gpu)
                return;
            }
            await client.request(
              "load",
              { modelId, mode: "cache-only" },
              { onEvent },
            );
            localAISession.notice = "";
          } catch (error) {
            const code = errorCode(error);
            if (code === "cache_write_failed" || code === "storage_low")
              cacheWriteFailed = true;
            if (code === "model_not_cached") cached = false;
            throw error;
          } finally {
            progress = null;
            void scanCache();
          }
        },
        signal,
      ),
    [],
  );

  const cancel = useCallback(() => {
    localAISession.cancel("settings");
    localAISession.cancel("momotalk");
  }, []);

  const remove = useCallback(async () => {
    await localAISession.run("settings", (client) =>
      client.request("delete", { modelId: localAISession.modelId }),
    );
    localAISession.notice = "";
    cacheWriteFailed = false;
    await scanCache();
  }, []);

  const selectModel = useCallback((modelId: string) => {
    if (localAISession.busy || localAISession.modelId === modelId) return;
    cached = null;
    cacheWriteFailed = false;
    localAISession.selectModel(modelId);
    void scanCache();
  }, []);
  return { ...state, prepare, cancel, remove, selectModel };
}
