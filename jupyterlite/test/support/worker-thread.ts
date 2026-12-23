/**
 * A Node worker thread playing the kernel's Web Worker: the real engine with
 * the mock module, `fetch` served from a bundle directory, and a download
 * cache kept in a directory so that it outlives the worker.  Each fetched URL
 * is appended to `fetchLog`.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { noStore, type Store } from "../../src/bundle/fetcher.ts";
import { ISOLATION_REQUIRED } from "../../src/isolation.ts";
import type { ToWorker } from "../../src/protocol.ts";
import { createEngine } from "../../src/worker/engine.ts";
import { createMockFactory, type MockOptions } from "../mock/emscripten.ts";

/** What the test passes to the thread. */
export interface ThreadData {
  readonly siteUrl: string;
  readonly siteDir: string;
  readonly cacheDir: string;
  readonly fetchLog: string;
  readonly isolated: boolean;
  readonly mock: MockOptions;
}

const data = workerData as ThreadData;

/** A store in a directory, one file per key. */
const directoryStore = (dir: string): Store => {
  const file = (key: string): string =>
    path.join(dir, createHash("sha256").update(key).digest("hex"));
  return {
    get: async (key) =>
      fs.readFile(file(key)).then(
        (b) => new Uint8Array(b),
        () => undefined,
      ),
    put: async (key, bytes) => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file(key), bytes);
    },
    remove: async (key) => fs.rm(file(key), { force: true }),
  };
};

/** Serves the site directory for URLs below the site URL. */
const siteFetch = async (url: string): Promise<Response> => {
  await fs.appendFile(data.fetchLog, `${url}\n`);
  if (!url.startsWith(data.siteUrl))
    throw new TypeError("NetworkError when attempting to fetch resource.");
  const relative = decodeURIComponent(
    new URL(url).pathname.slice(new URL(data.siteUrl).pathname.length),
  );
  return fs.readFile(path.join(data.siteDir, relative)).then(
    (bytes) => new Response(bytes),
    () => new Response(null, { status: 404, statusText: "Not Found" }),
  );
};

const engine = createEngine({
  post: (message) => parentPort!.postMessage(message),
  fetch: siteFetch,
  openStore: async () => directoryStore(data.cacheDir),
  noStore,
  importFactory: async () => createMockFactory(data.mock),
  isolationProblem: () => (data.isolated ? undefined : ISOLATION_REQUIRED),
  pageOrigin: new URL(data.siteUrl).origin,
  log: () => undefined,
  now: () => performance.now(),
});

parentPort!.on("message", (message: ToWorker) => engine(message));
