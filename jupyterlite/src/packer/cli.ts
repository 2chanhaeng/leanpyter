/**
 * `leanpyter-pack`: builds and checks bundle directories for the JupyterLite
 * kernel.  Run with `node src/packer/cli.ts` (Node 24 strips the types) or
 * the bundled `dist/leanpyter-pack.mjs`.
 */
import * as path from "node:path";
import { parseArgs } from "node:util";
import { messageOf } from "../json.ts";
import { DEFAULT_EXTENSIONS, writeBundle, writePacks } from "./bundle.ts";
import { DEFAULT_PART_SIZE } from "./store.ts";
import { verifyBundle } from "./verify.ts";

/** Usage text. */
const USAGE = `usage:
  leanpyter-pack bundle --runtime <dir> --lib <dir> [--lib <dir>...] --out <dir> [options]
      Builds a bundle: the entry module and WebAssembly binary from <runtime>,
      one pack per top-level library of the lib/lean trees, the pack index,
      and leanpyter-bundle.json. <out> must not exist or be empty.
  leanpyter-pack packs --lib <dir> [--lib <dir>...] --out <dir> [options]
      Only writes packs and index.json into <out>.
  leanpyter-pack verify <bundle-dir>
      Checks every part, file, and .olean file of a bundle.

options:
  --entry <name>          entry module in <runtime> (default leanpyter.mjs)
  --wasm <name>           WebAssembly binary in <runtime> (default leanpyter.wasm)
  --include <name>        another file of <runtime> to copy whole, such as a separate pthread
                          worker script (repeatable)
  --part-size <bytes>     largest file written (default ${DEFAULT_PART_SIZE}, 20 MiB)
  --no-gzip               store packs and the binary uncompressed
  --library <name>        pack only this library (repeatable; default all)
  --extension <ext>       pack files with this extension (repeatable; default ${DEFAULT_EXTENSIONS.join(" ")})
  --requires <lib=a,b>    add libraries that <lib> needs, besides those its .ilean files import
  --external <name>       a library packed elsewhere, as in the bundle the packs are added to:
                          requirements on it are kept (repeatable)
  --lean-version <v>      Lean version, when no .olean file says it
  --githash <hash>        Lean githash, when no .olean file says it`;

/** Reads `--requires Lib=A,B` options. */
export const parseRequires = (
  values: readonly string[],
): Readonly<Record<string, readonly string[]>> =>
  values.reduce<Readonly<Record<string, readonly string[]>>>((acc, value) => {
    const [name, list] = value.split("=", 2);
    if (name === undefined || name === "" || list === undefined)
      throw new Error(`--requires ${value}: expected <lib>=<a>,<b>`);
    return { ...acc, [name]: [...(acc[name] ?? []), ...list.split(",").filter((n) => n !== "")] };
  }, {});

/** Reads a positive byte count. */
const parseSize = (value: string | undefined): number => {
  if (value === undefined) return DEFAULT_PART_SIZE;
  const size = Number(value);
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error(`--part-size ${value}: expected a positive integer`);
  return size;
};

/** Runs the command line; returns the exit code. */
export const main = async (argv: readonly string[]): Promise<number> => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      runtime: { type: "string" },
      lib: { type: "string", multiple: true, default: [] },
      out: { type: "string" },
      entry: { type: "string", default: "leanpyter.mjs" },
      wasm: { type: "string", default: "leanpyter.wasm" },
      include: { type: "string", multiple: true, default: [] },
      "part-size": { type: "string" },
      "no-gzip": { type: "boolean", default: false },
      library: { type: "string", multiple: true, default: [] },
      extension: { type: "string", multiple: true, default: [] },
      requires: { type: "string", multiple: true, default: [] },
      external: { type: "string", multiple: true, default: [] },
      "lean-version": { type: "string" },
      githash: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  const log = (text: string): void => console.log(text);
  if (values.help || command === undefined) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const required = (name: string, value: string | undefined): string => {
    if (value === undefined) throw new Error(`${command} needs --${name}`);
    return value;
  };
  const packOptions = {
    libs: values.lib.map((l) => path.resolve(l)),
    partSize: parseSize(values["part-size"]),
    gzip: !values["no-gzip"],
    extensions: values.extension.length === 0 ? DEFAULT_EXTENSIONS : values.extension,
    only: values.library,
    requires: parseRequires(values.requires),
    external: values.external,
    log,
  };
  const leanOverride = {
    ...(values["lean-version"] === undefined ? {} : { version: values["lean-version"] }),
    ...(values.githash === undefined ? {} : { githash: values.githash }),
  };
  switch (command) {
    case "bundle": {
      const manifest = await writeBundle({
        ...packOptions,
        runtime: path.resolve(required("runtime", values.runtime)),
        entry: values.entry,
        wasm: values.wasm,
        include: values.include,
        out: path.resolve(required("out", values.out)),
        ...(leanOverride.version === undefined ? {} : { leanVersion: leanOverride.version }),
        ...(leanOverride.githash === undefined ? {} : { githash: leanOverride.githash }),
      });
      log(`wrote a bundle for Lean ${manifest.lean.version} (${manifest.lean.githash})`);
      return 0;
    }
    case "packs": {
      const index = await writePacks(
        { ...packOptions, out: path.resolve(required("out", values.out)) },
        leanOverride,
      );
      log(
        `wrote ${Object.keys(index.packs).length} packs for Lean ${index.lean.version} (${index.lean.githash})`,
      );
      return 0;
    }
    case "verify": {
      const [dir] = rest;
      if (dir === undefined) throw new Error("verify needs a bundle directory");
      const verified = await verifyBundle(dir, log);
      log(
        `bundle OK: Lean ${verified.manifest.lean.version} (${verified.manifest.lean.githash}), ` +
          `${verified.packs} packs, ${verified.files} files, ${verified.fileBytes} bytes`,
      );
      return 0;
    }
    default:
      console.error(`unknown command '${command}'\n${USAGE}`);
      return 2;
  }
};

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error: unknown) => {
      console.error(`leanpyter-pack: ${messageOf(error)}`);
      process.exitCode = 1;
    },
  );
}
