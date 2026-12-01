import { build } from "esbuild";
import { mkdir, cp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
await build({
  entryPoints: ["src/workers/local-ai.worker.ts"],
  bundle: true,
  // LiteRT uses importScripts; LocalAIClient must load this as a classic Worker.
  format: "iife",
  target: "es2022",
  minify: true,
  legalComments: "linked",
  outfile: "public/local-ai-worker.bundle.js",
  define: { "import.meta.env.BASE_URL": '"/"' },
});
const runtime = dirname(fileURLToPath(import.meta.resolve("@litert-lm/core")));
await rm("public/vendor/litert-lm/0.17.1", { recursive: true, force: true });
await mkdir("public/vendor/litert-lm/0.17.1", { recursive: true });
await cp(`${runtime}/../wasm`, "public/vendor/litert-lm/0.17.1", {
  recursive: true,
});

// Keep publishing the original single-thread proxy and worker at their exact
// URLs for already-open tabs. The new proxy is built from the patched TS
// sources instead of changing the distributed ESM entry behind runtime.js.
const cpuPackage = dirname(
  fileURLToPath(import.meta.resolve("@wllama/wllama/package.json")),
);
const cpuOut = "public/vendor/wllama/2.3.7";
await mkdir(cpuOut, { recursive: true });
for (const [entry, filename] of [
  ["esm/index.js", "runtime.js"],
  ["src/wllama.ts", "runtime-pthreads-v1.js"],
]) {
  await build({
    stdin: {
      contents: `export { Wllama } from "@wllama/wllama/${entry}";`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: "iife",
    globalName: "MoluCpuRuntime",
    target: "es2022",
    minify: true,
    outfile: `${cpuOut}/${filename}`,
  });
}
const [emscripten, worker] = await Promise.all([
  readFile(`${cpuPackage}/src/single-thread/wllama.js`, "utf8"),
  readFile(`${cpuPackage}/src/workers-code/llama-cpp.js`, "utf8"),
]);
// The upstream bridge calls wModuleInit() after configuring Module. Pass that
// object as Emscripten's local Module, retaining its locateFile and FS hooks.
await writeFile(
  `${cpuOut}/inference-worker.js`,
  [
    'const RUN_OPTIONS = { nbThread: 1, pathConfig: { "wllama.wasm": new URL("wllama.wasm", self.location.href).href } };',
    `function initNative(Module) { ${emscripten}\n}`,
    "function wModuleInit() { initNative(Module); }",
    worker,
  ].join("\n"),
);
await cp(
  `${cpuPackage}/esm/single-thread/wllama.wasm`,
  `${cpuOut}/wllama.wasm`,
);
await cp(`${cpuPackage}/LICENCE`, `${cpuOut}/LICENCE.txt`);

// In 2.3.7 the Emscripten main and pthread entrypoints are the same script.
// The first module.init supplies [script URL, { pathConfig, nbThread }]. Keep
// the bridge's `let Module` local and expose its configured object to the
// imported script's global `var Module`. Emscripten starts dedicated workers
// directly at the same URL (name: "em-pthread"), without a Blob or eval.
const threaded = `${cpuOut}/multi-thread`;
await mkdir(threaded, { recursive: true });
await Promise.all([
  cp(`${cpuPackage}/esm/multi-thread/wllama.wasm`, `${threaded}/wllama.wasm`),
  cp(`${cpuPackage}/src/multi-thread/wllama.js`, `${threaded}/wllama.js`),
  writeFile(
    `${threaded}/inference-worker.js`,
    [
      "self.onmessage = function initializeBridge(event) {",
      "  const RUN_OPTIONS = event.data.args[1];",
      "  function wModuleInit() {",
      "    self.Module = Module;",
      "    importScripts(Module.mainScriptUrlOrBlob);",
      "  }",
      worker,
      "  return self.onmessage(event);",
      "};",
    ].join("\n"),
  ),
]);
