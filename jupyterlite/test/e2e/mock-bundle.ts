/**
 * Builds a bundle whose runtime is the mock module compiled for browsers, for
 * trying the kernel in a real JupyterLite site without a WebAssembly Lean:
 *
 *     node test/e2e/mock-bundle.ts <out-dir>
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { build } from "esbuild";
import { writeBundle } from "../../src/packer/bundle.ts";
import { MOCK_LEAN, removeTempDirs, tempDir, writeFakeLib } from "../support/bundle.ts";

const out = process.argv[2];
if (out === undefined) throw new Error("usage: node test/e2e/mock-bundle.ts <out-dir>");

const work = await tempDir("e2e");
const runtime = path.join(work, "runtime");
const lib = path.join(work, "lib");
await fs.mkdir(runtime);
await writeFakeLib(lib);
await fs.writeFile(
  path.join(work, "entry.ts"),
  `import { createMockFactory } from ${JSON.stringify(new URL("../mock/emscripten.ts", import.meta.url).pathname)};\n` +
    `export default createMockFactory(${JSON.stringify({ lean: MOCK_LEAN.version, githash: MOCK_LEAN.githash })});\n`,
);
await build({
  entryPoints: [path.join(work, "entry.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  outfile: path.join(runtime, "leanpyter.mjs"),
  logLevel: "warning",
});
await fs.writeFile(path.join(runtime, "leanpyter.wasm"), randomBytes(3 * 1024 * 1024));
const manifest = await writeBundle({
  libs: [lib],
  runtime,
  entry: "leanpyter.mjs",
  wasm: "leanpyter.wasm",
  include: [],
  out: path.resolve(out),
  partSize: 1024 * 1024,
  gzip: true,
  extensions: [".olean"],
  only: [],
  requires: {},
  log: (text) => console.log(text),
});
await removeTempDirs();
console.log(`wrote a mock bundle for Lean ${manifest.lean.version} to ${out}`);
