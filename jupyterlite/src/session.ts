/**
 * The page's side of one worker: starts it, sends calls and pack loads, keeps
 * track of what has loaded, and interrupts calls through the shared flag.
 *
 * Failures are values, not rejections: once the worker fails to start or the
 * runtime dies, every pending and later request resolves with that problem.
 * A dead worker is terminated at once, to give its memory back.
 */
import type { Amount } from "./progress.ts";
import type {
  BundleInfo,
  CallKind,
  FromWorker,
  InitSettings,
  PackSummary,
  ToWorker,
} from "./protocol.ts";
import { deferred } from "./deferred.ts";

/** Why the session cannot serve requests. */
export interface Problem {
  /** `failed`: the bundle did not load or Lean did not boot; `died`: the runtime stopped. */
  readonly kind: "failed" | "died";
  readonly message: string;
}

/** What `leanpyter_web_call_init` reported. */
export interface ReadyInfo {
  readonly lean: string;
  readonly githash: string;
}

/** Whether a result is a problem. */
export const isProblem = (value: unknown): value is Problem =>
  typeof value === "object" && value !== null && "kind" in value && "message" in value;

/** A connection to a worker, in the browser or in tests. */
export interface WorkerPort {
  readonly post: (message: ToWorker) => void;
  readonly terminate: () => void;
}

/** Creates a port whose worker reports to these handlers. */
export type PortFactory = (
  onMessage: (message: FromWorker) => void,
  onError: (message: string) => void,
) => WorkerPort;

/** What the session starts the worker with. */
export interface SessionOptions {
  readonly bundleUrl: string;
  readonly init: InitSettings;
  readonly useCache: boolean;
  readonly preload: readonly string[];
}

/** A running kernel worker. */
export interface Session {
  /** The bundle's Lean build and packs, once the manifest is read. */
  readonly bundle: Promise<BundleInfo | Problem>;
  /** Resolves once Lean has booted. */
  readonly ready: Promise<ReadyInfo | Problem>;
  readonly problem: () => Problem | undefined;
  /** Runs one request; `onEmit` gets the JSON text of each output. Calls must not overlap. */
  readonly call: (
    kind: CallKind,
    content: string,
    onEmit: (output: string) => void,
  ) => Promise<string | Problem>;
  /** Loads packs; resolves with the error of the first that failed, if any. */
  readonly load: (names: readonly string[]) => Promise<string | Problem | undefined>;
  readonly isLoaded: (name: string) => boolean;
  /** Bytes downloaded of the runtime (`""`) or a pack, as last reported. */
  readonly progress: (target: string) => Amount | undefined;
  /** Calls `listener` on every progress report until the returned function is called. */
  readonly onProgress: (listener: () => void) => () => void;
  /** Sets the interrupt flag if an `execute` call is running. */
  readonly interrupt: () => boolean;
  readonly terminate: () => void;
}

/** The progress key of the runtime. */
export const RUNTIME_TARGET = "";

/** A pack's state on the page. */
type PackState =
  | { readonly status: "loading"; readonly done: Promise<string | Problem | undefined> }
  | { readonly status: "loaded" };

/** Starts a worker for a kernel. */
export const startSession = (options: SessionOptions, createPort: PortFactory): Session => {
  const bundle = deferred<BundleInfo | Problem>();
  const ready = deferred<ReadyInfo | Problem>();
  const packs = new Map<string, PackState>();
  const waiters = new Map<string, (result: string | Problem | undefined) => void>();
  const progress = new Map<string, Amount>();
  const listeners = new Set<() => void>();
  let problem: Problem | undefined;
  let interruptFlag:
    | { readonly memory: WebAssembly.Memory | SharedArrayBuffer; readonly address: number }
    | undefined;
  let pending:
    | {
        readonly id: number;
        readonly kind: CallKind;
        readonly onEmit: (output: string) => void;
        readonly resolve: (r: string | Problem) => void;
      }
    | undefined;
  let nextId = 0;
  let terminated = false;

  const settle = (name: string, result: string | Problem | undefined): void => {
    if (result === undefined) packs.set(name, { status: "loaded" });
    else packs.delete(name);
    waiters.get(name)?.(result);
    waiters.delete(name);
  };

  const stop = (p: Problem): void => {
    if (problem !== undefined) return;
    problem = p;
    bundle.resolve(p);
    ready.resolve(p);
    pending?.resolve(p);
    pending = undefined;
    [...waiters.keys()].forEach((name) => settle(name, p));
    terminate();
  };

  const onMessage = (message: FromWorker): void => {
    if (terminated) return;
    switch (message.type) {
      case "bundle":
        bundle.resolve(message.info);
        break;
      case "ready":
        interruptFlag = { memory: message.memory, address: message.flagAddress };
        ready.resolve({ lean: message.lean, githash: message.githash });
        break;
      case "emit":
        pending?.onEmit(message.output);
        break;
      case "reply":
        if (pending?.id === message.id) {
          pending.resolve(message.reply);
          pending = undefined;
        }
        break;
      case "progress":
        progress.set(message.target.kind === "runtime" ? RUNTIME_TARGET : message.target.name, {
          doneBytes: message.doneBytes,
          totalBytes: message.totalBytes,
        });
        listeners.forEach((listener) => listener());
        break;
      case "loaded":
        settle(message.name, undefined);
        break;
      case "loadFailed":
        settle(message.name, message.message);
        break;
      case "failed":
        stop({ kind: "failed", message: message.message });
        break;
      case "died":
        stop({ kind: "died", message: message.message });
        break;
    }
  };

  const port = createPort(onMessage, (error) =>
    stop({
      kind: problem === undefined && interruptFlag !== undefined ? "died" : "failed",
      message: `the kernel worker failed: ${error}`,
    }),
  );

  const terminate = (): void => {
    if (terminated) return;
    terminated = true;
    port.terminate();
  };

  const load = (names: readonly string[]): Promise<string | Problem | undefined> => {
    if (problem !== undefined) return Promise.resolve(problem);
    const fresh = names.filter((name) => !packs.has(name));
    fresh.forEach((name) => {
      const done = new Promise<string | Problem | undefined>((resolve) =>
        waiters.set(name, resolve),
      );
      packs.set(name, { status: "loading", done });
    });
    if (fresh.length > 0) port.post({ type: "load", names: fresh });
    const results = names.map((name) => {
      const state = packs.get(name);
      return state?.status === "loading" ? state.done : Promise.resolve(undefined);
    });
    return Promise.all(results).then((all) => all.find((r) => r !== undefined));
  };

  port.post({ type: "start", ...options });

  return {
    bundle: bundle.promise,
    ready: ready.promise,
    problem: () => problem,
    call: (kind, content, onEmit) => {
      if (problem !== undefined) return Promise.resolve(problem);
      if (pending !== undefined) throw new Error("leanpyter: calls must not overlap");
      const id = nextId++;
      return new Promise((resolve) => {
        pending = { id, kind, onEmit, resolve };
        port.post({ type: "call", id, kind, content });
      });
    },
    load,
    isLoaded: (name) => packs.get(name)?.status === "loaded",
    progress: (target) => progress.get(target),
    onProgress: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    interrupt: () => {
      if (interruptFlag === undefined || pending?.kind !== "execute") return false;
      const { memory, address } = interruptFlag;
      const buffer = memory instanceof WebAssembly.Memory ? memory.buffer : memory;
      Atomics.store(new Int32Array(buffer), address >> 2, 1);
      return true;
    },
    terminate,
  };
};

/** A session that cannot start, for settings or a page that rule the kernel out. */
export const failedSession = (message: string): Session => {
  const problem: Problem = { kind: "failed", message };
  return {
    bundle: Promise.resolve(problem),
    ready: Promise.resolve(problem),
    problem: () => problem,
    call: async () => problem,
    load: async () => problem,
    isLoaded: () => false,
    progress: () => undefined,
    onProgress: () => () => undefined,
    interrupt: () => false,
    terminate: () => undefined,
  };
};

/** The packs a session knows, by name. */
export const packsByName = (info: BundleInfo): ReadonlyMap<string, PackSummary> =>
  new Map(info.packs.map((p) => [p.name, p]));
