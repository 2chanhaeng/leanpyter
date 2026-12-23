/**
 * Messages between the kernel on the page and its worker.
 *
 * The page starts the worker, which loads the bundle, boots Lean, and posts
 * `ready` with the shared memory and the address of the interrupt flag.  The
 * page then sends one `call` at a time; while Lean runs it, the worker posts
 * each output as `emit` and finally the `reply`.  Packs load on `load`
 * requests, between calls, with `progress` along the way.
 */
import type { LeanBuild } from "./bundle/format.ts";

/** Settings for `leanpyter_web_call_init`, as `web/README.md` describes them. */
export interface InitSettings {
  readonly searchPath: string;
  readonly snapshotLimit?: number;
  readonly memoryLimitBytes?: number;
  readonly importReserveBytes?: number;
  readonly memoryWarnBytes?: number;
}

/** Request kinds of `leanpyter_web_call`. */
export type CallKind = "execute" | "is_complete" | "inspect" | "complete" | "memory";

/** What the page knows about a pack before loading it. */
export interface PackSummary {
  readonly name: string;
  readonly requires: readonly string[];
  /** Bytes to download. */
  readonly storedBytes: number;
  /** Bytes of `.olean` data. */
  readonly size: number;
}

/** The bundle as its manifest and pack index describe it. */
export interface BundleInfo {
  readonly lean: LeanBuild;
  readonly packs: readonly PackSummary[];
}

/** What is being loaded: the runtime or a pack. */
export type Target =
  | { readonly kind: "runtime" }
  | { readonly kind: "pack"; readonly name: string };

/** From the page to the worker. */
export type ToWorker =
  | {
      readonly type: "start";
      /** Absolute URL of the bundle directory, ending in `/`. */
      readonly bundleUrl: string;
      readonly init: InitSettings;
      readonly useCache: boolean;
      /** Packs to load right after booting. */
      readonly preload: readonly string[];
    }
  | {
      readonly type: "call";
      readonly id: number;
      readonly kind: CallKind;
      readonly content: string;
    }
  | { readonly type: "load"; readonly names: readonly string[] };

/** From the worker to the page. */
export type FromWorker =
  | { readonly type: "bundle"; readonly info: BundleInfo }
  | {
      readonly type: "ready";
      /** The runtime's shared memory. */
      readonly memory: WebAssembly.Memory | SharedArrayBuffer;
      /** Address of the interrupt flag, an `Int32` in `memory`. */
      readonly flagAddress: number;
      /** What `leanpyter_web_call_init` answered. */
      readonly lean: string;
      readonly githash: string;
    }
  | { readonly type: "emit"; readonly output: string }
  | { readonly type: "reply"; readonly id: number; readonly reply: string }
  | {
      readonly type: "progress";
      readonly target: Target;
      readonly doneBytes: number;
      readonly totalBytes: number;
    }
  | { readonly type: "loaded"; readonly name: string }
  | { readonly type: "loadFailed"; readonly name: string; readonly message: string }
  /** The bundle could not be loaded or Lean did not boot; the kernel cannot run. */
  | { readonly type: "failed"; readonly message: string }
  /** The runtime exited or aborted; its state is lost. */
  | { readonly type: "died"; readonly message: string };
