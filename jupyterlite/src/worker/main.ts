/**
 * Entry of the kernel's module worker in the browser: connects the engine to
 * the worker's messages, `fetch`, the Cache API, and dynamic `import`.
 */
import { noStore, openCacheStore, type Log } from "../bundle/fetcher.ts";
import { isolationProblem } from "../isolation.ts";
import type { ToWorker } from "../protocol.ts";
import type { ModuleFactory } from "./emscripten.ts";
import { createEngine } from "./engine.ts";

/** The Cache API cache holding downloaded parts, keyed by URL and SHA-256. */
const CACHE_NAME = "leanpyter-parts-v1";

const scope = self as unknown as DedicatedWorkerGlobalScope;

const log: Log = (level, text) => (level === "warn" ? console.warn(text) : console.info(text));

const engine = createEngine({
  post: (message) => scope.postMessage(message),
  fetch: (url, init) => fetch(url, init),
  openStore: () => openCacheStore("caches" in scope ? scope.caches : undefined, CACHE_NAME, log),
  noStore,
  importFactory: async (url) =>
    ((await import(/* webpackIgnore: true */ url)) as { default: ModuleFactory }).default,
  isolationProblem: () => isolationProblem(scope),
  pageOrigin: scope.location.origin,
  log,
  now: () => performance.now(),
});

scope.onmessage = (event: MessageEvent<ToWorker>) => engine(event.data);
