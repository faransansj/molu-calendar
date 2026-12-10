// WebKit's ephemeral Cache Storage loses entries even on a same-tab reload.
// Its IndexedDB retains byte arrays (but cannot store Blobs in that mode).
export function usesModelChunks(ua = globalThis.navigator?.userAgent ?? "") {
  return /AppleWebKit\//.test(ua) && !/(?:Chrome|Chromium)\//.test(ua);
}

const STORE = "parts";
const PART_BYTES = 4 * 1024 * 1024;
let connection: Promise<IDBDatabase> | undefined;
function database() {
  return (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("molu-model-files", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => {
      connection = undefined;
      reject(open.error);
    };
    open.onsuccess = () => {
      const db = open.result;
      db.onclose = db.onversionchange = () => {
        db.close();
        connection = undefined;
      };
      resolve(db);
    };
  }));
}

async function request<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const op = run(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(op.result);
    tx.onabort = () => reject(tx.error ?? op.error);
  });
}

// All mutations use the caller's cross-tab artifact lock. The length marker
// (-1) is written only after EOF and all parts have committed. A killed Worker
// can leave unmarked parts, never a hit; retry/deletion reclaim those first.
export function chunkCache(id: string) {
  const remove = (prefix: string[]) =>
    request("readwrite", (s) =>
      s.delete(IDBKeyRange.bound(prefix, [...prefix, []])),
    );
  return {
    deleteAll: () => remove([id]),
    delete: (url: string) => remove([id, url]),
    async match(url: string) {
      const size: unknown = await request("readonly", (s) =>
        s.get([id, url, -1]),
      );
      if (typeof size !== "number") return undefined;
      let offset = 0;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              const part: unknown = await request("readonly", (s) =>
                s.get([id, url, offset]),
              );
              if (
                !(part instanceof Uint8Array) ||
                part.byteLength !== Math.min(PART_BYTES, size - offset)
              )
                throw new Error("저장된 모델 조각을 읽지 못했어요.");
              offset += part.byteLength;
              controller.enqueue(part);
              if (offset === size) controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "Content-Length": String(size) } },
      );
    },
    async put(url: string, response: Response) {
      const size = Number(response.headers.get("Content-Length"));
      const reader = response.body!.getReader();
      let offset = 0;
      let used = 0;
      let part = new Uint8Array(Math.min(PART_BYTES, size));
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (let pos = 0; pos < value.length;) {
            const count = Math.min(part.length - used, value.length - pos);
            part.set(value.subarray(pos, pos + count), used);
            pos += count;
            used += count;
            if (used === part.length) {
              await request("readwrite", (s) => s.put(part, [id, url, offset]));
              offset += used;
              used = 0;
              if (part.length > size - offset)
                part = new Uint8Array(size - offset);
            }
          }
        }
        // The upstream stream enforces the pinned size before closing.
        await request("readwrite", (s) => s.put(offset, [id, url, -1]));
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        await remove([id, url]).catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    },
  };
}
