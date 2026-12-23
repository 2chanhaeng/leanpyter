/**
 * A stand-in for the Emscripten module of the real bundle, implementing the
 * contract of `web/README.md`: boot once, init with settings, calls with C
 * strings in a shared `WebAssembly.Memory`, outputs through
 * `Module.leanpyterEmit`, an interrupt flag polled with `Atomics.load`, and
 * `onAbort` when the runtime dies.
 *
 * Cells are lines of fake commands:
 *
 * - `import A.B`: fails like Lean with `missingModule` unless
 *   `<searchPath>/A/B.olean` exists; the first component's `.olean` and
 *   directory must exist too
 * - `#print "text"`, `#warn "text"`: a stdout or stderr stream
 * - `#fail "text"`: a Lean error
 * - `#loop`: runs until the interrupt flag is set, then reports `Interrupted`
 * - `#memory`: the `MemoryLimit` refusal of an import
 * - `#notice`: the memory warning on stderr
 * - `#abort`: calls `onAbort` and throws, as an out-of-memory abort does
 * - `#exit`: throws an `ExitStatus`, as `exit()` does
 */
import type {
  LeanpyterModule,
  ModuleArguments,
  ModuleFactory,
} from "../../src/worker/emscripten.ts";

/** Address of the interrupt flag in the mock's memory. */
const FLAG_ADDRESS = 1024;

/** Where allocations start. */
const HEAP_START = 4096;

/** WebAssembly pages of the mock's memory. */
const MEMORY_PAGES = 64;

/** How long `#loop` runs without an interrupt before giving up, in milliseconds. */
const LOOP_LIMIT_MS = 20_000;

/** The memory refusal text of `LeanpyterWeb.memoryRefusal`. */
const MEMORY_REFUSAL =
  "leanpyter: not enough memory for this import (3500 MiB in use). Earlier imports are not freed; " +
  "a different import list needs new memory. Restart the kernel to import it. Cells without new imports still work.";

/** The memory notice of `LeanpyterWeb.memoryNotice`. */
const MEMORY_NOTICE =
  "leanpyter: 3100 MiB of the 4096 MiB address space is in use. If it runs out the kernel stops and the notebook's state is lost.\n";

/** How the mock reports itself. */
export interface MockOptions {
  readonly lean: string;
  readonly githash: string;
}

/** An error a cell reports. */
interface Failure {
  readonly ename: string;
  readonly evalue: string;
  readonly missingModule?: string;
}

/** A thrown `exit()`, as Emscripten throws it. */
class ExitStatus extends Error {
  override readonly name = "ExitStatus";
  readonly status: number;
  constructor(status: number) {
    super(`Program terminated with exit(${status})`);
    this.status = status;
  }
}

/** The text in quotes after a command. */
const quoted = (line: string): string => /"(.*)"/.exec(line)?.[1] ?? "";

/** Creates the module factory of a mock bundle. */
export const createMockFactory =
  (options: MockOptions): ModuleFactory =>
  async (args: ModuleArguments): Promise<LeanpyterModule> => {
    if (!(args.wasmBinary instanceof ArrayBuffer) || args.wasmBinary.byteLength === 0) {
      throw new Error("mock: no wasmBinary");
    }
    const memory = new WebAssembly.Memory({
      initial: MEMORY_PAGES,
      maximum: MEMORY_PAGES,
      shared: true,
    });
    const files = new Map<string, Uint8Array>();
    const dirs = new Set<string>(["/"]);
    let next = HEAP_START;
    let booted = false;
    let searchPath = "/lib/lean";
    let executionCount = 0;

    const bytes = (): Uint8Array => new Uint8Array(memory.buffer);
    const flag = (): Int32Array => new Int32Array(memory.buffer);
    const malloc = (size: number): number => {
      const pointer = next;
      next += size + 8 - (size % 8);
      if (next > memory.buffer.byteLength) next = HEAP_START;
      return pointer;
    };
    const stringToNewUTF8 = (text: string): number => {
      const encoded = new TextEncoder().encode(text);
      const pointer = malloc(encoded.length + 1);
      bytes().set(encoded, pointer);
      bytes()[pointer + encoded.length] = 0;
      return pointer;
    };
    const UTF8ToString = (pointer: number): string => {
      const all = bytes();
      const end = all.indexOf(0, pointer);
      return new TextDecoder().decode(all.slice(pointer, end));
    };
    const exists = (path: string): boolean => files.has(path) || dirs.has(path);
    const emit = (output: object): void => args.leanpyterEmit(JSON.stringify(output));

    const importFailure = (module: string): Failure | undefined => {
      const components = module.split(".");
      const top = `${searchPath}/${components[0]}`;
      if (!exists(`${top}.olean`) && !exists(top)) {
        return {
          ename: "LeanError",
          evalue: `<cell>:1:0: unknown module prefix '${components[0]}'`,
          missingModule: components[0]!,
        };
      }
      const file = `${searchPath}/${components.join("/")}.olean`;
      return exists(file)
        ? undefined
        : {
            ename: "LeanError",
            evalue: `<cell>:1:0: object file ${file} of module ${module} does not exist`,
            missingModule: module,
          };
    };

    const run = (code: string, silent: boolean): Failure | undefined => {
      for (const raw of code.split("\n")) {
        const line = raw.trim();
        if (line.startsWith("import ")) {
          const failure = importFailure(line.slice("import ".length).trim());
          if (failure !== undefined) return failure;
        } else if (line.startsWith("#print")) {
          if (!silent) emit({ type: "stream", name: "stdout", text: `${quoted(line)}\n` });
        } else if (line.startsWith("#warn")) {
          if (!silent) emit({ type: "stream", name: "stderr", text: `${quoted(line)}\n` });
        } else if (line.startsWith("#fail")) {
          return { ename: "LeanError", evalue: `<cell>:1:0: ${quoted(line)}` };
        } else if (line === "#loop") {
          const started = Date.now();
          while (Atomics.load(flag(), FLAG_ADDRESS >> 2) === 0) {
            if (Date.now() - started > LOOP_LIMIT_MS)
              return { ename: "LeanError", evalue: "#loop was never interrupted" };
          }
          return { ename: "Interrupted", evalue: "execution was interrupted" };
        } else if (line === "#memory") {
          return { ename: "MemoryLimit", evalue: MEMORY_REFUSAL };
        } else if (line === "#notice") {
          if (!silent) emit({ type: "stream", name: "stderr", text: MEMORY_NOTICE });
        } else if (line === "#abort") {
          args.printErr("INTERNAL PANIC: out of memory");
          args.onAbort("OOM");
          throw new WebAssembly.RuntimeError("Aborted(OOM)");
        } else if (line === "#exit") {
          throw new ExitStatus(1);
        }
      }
      return undefined;
    };

    const execute = (content: Record<string, unknown>): object => {
      const silent = content["silent"] === true;
      const storeHistory = content["store_history"] !== false;
      Atomics.store(flag(), FLAG_ADDRESS >> 2, 0);
      if (storeHistory && !silent) executionCount++;
      const failure = run(String(content["code"] ?? ""), silent);
      const leanpyter = {
        diagnostics: failure === undefined ? [] : [{ severity: "error", message: failure.evalue }],
        ...(failure?.missingModule === undefined ? {} : { missingModule: failure.missingModule }),
      };
      if (failure !== undefined) {
        const traceback = [failure.evalue];
        if (!silent)
          emit({ type: "error", ename: failure.ename, evalue: failure.evalue, traceback });
        return {
          content: {
            status: "error",
            execution_count: executionCount,
            ename: failure.ename,
            evalue: failure.evalue,
            traceback,
          },
          metadata: { leanpyter },
        };
      }
      const expressions = (content["user_expressions"] ?? {}) as Record<string, unknown>;
      const userExpressions = Object.fromEntries(
        Object.entries(expressions).map(([name, term]) => [
          name,
          { status: "ok", data: { "text/plain": `value of ${String(term)}` }, metadata: {} },
        ]),
      );
      return {
        content: {
          status: "ok",
          execution_count: executionCount,
          payload: [],
          user_expressions: userExpressions,
        },
        metadata: { leanpyter },
      };
    };

    const handle = (kind: string, content: Record<string, unknown>): object => {
      const code = String(content["code"] ?? "");
      switch (kind) {
        case "execute":
          return execute(content);
        case "is_complete":
          return { content: { status: code.trimEnd().endsWith(":=") ? "incomplete" : "complete" } };
        case "complete":
          return {
            content: {
              status: "ok",
              matches: ["Nat.add", "Nat.succ"],
              cursor_start: 0,
              cursor_end: code.length,
              metadata: {},
            },
          };
        case "inspect":
          return {
            content: {
              status: "ok",
              found: true,
              data: { "text/plain": `inspected ${code}` },
              metadata: {},
            },
          };
        case "memory":
          return { content: { heapUsedBytes: next, cachedImports: 0 } };
        default:
          return { kernelError: `unknown request kind '${kind}'` };
      }
    };

    return {
      _leanpyter_web_boot: () => {
        if (booted) throw new Error("mock: booted twice");
        booted = true;
        return 0;
      },
      _leanpyter_web_call_init: (config) => {
        searchPath =
          (JSON.parse(UTF8ToString(config)) as { searchPath?: string }).searchPath ?? searchPath;
        return stringToNewUTF8(JSON.stringify({ lean: options.lean, githash: options.githash }));
      },
      _leanpyter_web_call: (kind, content) =>
        stringToNewUTF8(
          JSON.stringify(
            handle(
              UTF8ToString(kind),
              JSON.parse(UTF8ToString(content)) as Record<string, unknown>,
            ),
          ),
        ),
      _leanpyter_web_interrupt_flag: () => FLAG_ADDRESS,
      _free: () => undefined,
      stringToNewUTF8,
      UTF8ToString,
      wasmMemory: memory,
      FS: {
        mkdirTree: (path) => {
          const parts = path.split("/").filter((p) => p !== "");
          parts.forEach((_, i) => dirs.add(`/${parts.slice(0, i + 1).join("/")}`));
        },
        writeFile: (path, data) => {
          const parent = path.slice(0, path.lastIndexOf("/")) || "/";
          if (!dirs.has(parent)) throw new Error(`mock FS: no directory ${parent}`);
          files.set(path, data);
        },
      },
    };
  };
