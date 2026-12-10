import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { useLocalAI } from "../../hooks/useLocalAI.ts";
import { localAISession as session } from "./session.ts";

// Exercise the session's real visibility listener; only the Worker transport is
// controlled. No adapter, model download or GPU inference occurs in this test.
const document = vi.hoisted(() => {
  // The session registers its visibility listener when its module loads.
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", document);
  vi.stubGlobal("addEventListener", vi.fn());
  return document;
});

function readHook<T>(useHook: () => T) {
  let snapshot!: T;
  function Probe() {
    snapshot = useHook();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return snapshot;
}

function setup() {
  document.hidden = false;
  const worker = { postMessage: vi.fn(), terminate: vi.fn() };
  const create = vi.fn(() => worker as unknown as Worker);
  session.client.workerFactory = create;
  return { worker, create, ai: readHook(useLocalAI) };
}

afterAll(() => vi.unstubAllGlobals());

describe("local AI preparation preflight", () => {
  it.each(["signal", "stop", "hide"])(
    "%s cancels before the Worker reports its first download progress",
    async (reason) => {
      const { worker, ai } = setup();
      const controller = new AbortController();
      const loading = ai.prepare("download", controller.signal);
      expect(session.owner).toBe("settings");
      if (reason === "signal") controller.abort();
      else if (reason === "stop") ai.cancel();
      else {
        document.hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      }
      await expect(loading).rejects.toMatchObject({
        code: reason === "hide" ? "hidden" : "cancelled",
      });
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(worker.postMessage).toHaveBeenCalledOnce();
      expect(session.busy).toBe(false);
      expect(session.ready).toBe(false);
    },
  );

  it("reports a failed runtime check without trying to load the model", async () => {
    const { ai, worker } = setup();
    try {
      const saving = ai.prepare("download");
      const [{ id, action }] = worker.postMessage.mock.lastCall!;
      expect(action).toBe("download");
      session.client.worker!.onmessage!({
        data: {
          id,
          done: true,
          error: { code: "webgpu_unsupported", message: "GPU unavailable" },
        },
      } as MessageEvent);
      await expect(saving).rejects.toMatchObject({ code: "webgpu_unsupported" });
      expect(session.ready).toBe(false);
      expect(worker.postMessage).toHaveBeenCalledOnce();
    } finally {
      session.client.stop();
    }
  });

  it("never starts a Worker when aborted or already hidden", async () => {
    const { create, ai } = setup();
    await expect(
      ai.prepare("cache-only", AbortSignal.abort()),
    ).rejects.toMatchObject({ code: "cancelled" });
    document.hidden = true;
    await expect(ai.prepare("cache-only")).rejects.toMatchObject({
      code: "hidden",
    });
    expect(create).not.toHaveBeenCalled();
  });
});
