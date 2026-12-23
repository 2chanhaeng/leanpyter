/**
 * A kernel core on a session whose worker is a Node worker thread running the
 * mock module, with the messages it sends recorded per request.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { createCore, type Core } from "../../src/core.ts";
import type { JsonObject } from "../../src/json.ts";
import type { Header, Message, Request } from "../../src/messages.ts";
import type { FromWorker } from "../../src/protocol.ts";
import { startSession, type PortFactory, type Session } from "../../src/session.ts";
import { DEFAULT_SEARCH_PATH } from "../../src/settings.ts";
import { MOCK_LEAN, tempDir } from "./bundle.ts";
import type { ThreadData } from "./worker-thread.ts";

/** Where the mock site serves its files. */
export const SITE_URL = "http://site.test/";

/** The thread's script. */
const threadUrl = new URL("./worker-thread.ts", import.meta.url);

/** A port to a Node worker thread running the engine. */
export const threadPort =
  (data: ThreadData): PortFactory =>
  (onMessage, onError) => {
    const worker = new Worker(threadUrl, { workerData: data });
    let terminated = false;
    worker.on("message", (message: FromWorker) => onMessage(message));
    worker.on("error", (error) => onError(error.message));
    worker.on("exit", (code) => {
      if (!terminated) onError(`the worker exited with code ${code}`);
    });
    return {
      post: (message) => worker.postMessage(message),
      terminate: () => {
        terminated = true;
        void worker.terminate();
      },
    };
  };

/** A site holding a bundle, a download cache, and a log of fetched URLs. */
export interface Site {
  readonly dir: string;
  readonly cacheDir: string;
  readonly fetchLog: string;
}

/** A site serving a bundle directory at `leanpyter/`. */
export const siteFor = async (bundleDir: string): Promise<Site> => {
  const dir = await tempDir("site");
  await fs.cp(bundleDir, path.join(dir, "leanpyter"), { recursive: true });
  return { dir, cacheDir: path.join(dir, ".cache"), fetchLog: path.join(dir, ".fetched") };
};

/** URLs fetched so far. */
export const fetched = async (site: Site): Promise<readonly string[]> =>
  (await fs.readFile(site.fetchLog, "utf8").catch(() => "")).split("\n").filter((l) => l !== "");

/** A running kernel under test. */
export interface TestKernel {
  readonly core: Core;
  readonly session: Session;
  readonly sent: Message[];
  /** Sends a request and resolves with the messages it caused once it is done. */
  readonly request: (msgType: string, content?: JsonObject) => Promise<readonly Message[]>;
  /** Sends a request without waiting; resolves like `request`. */
  readonly start: (
    msgType: string,
    content?: JsonObject,
  ) => { readonly header: Header; readonly done: Promise<readonly Message[]> };
  readonly dispose: () => void;
}

/** A request header. */
const header = (msgType: string): Header => ({
  msg_id: randomUUID(),
  msg_type: msgType,
  session: "test-session",
  username: "test",
  date: new Date().toISOString(),
  version: "5.3",
});

/** Starts a kernel on a site. */
export const startKernel = (
  site: Site,
  options: {
    readonly isolated?: boolean;
    readonly preload?: readonly string[];
    readonly useCache?: boolean;
  } = {},
): TestKernel => {
  const preload = options.preload ?? ["Init"];
  const session = startSession(
    {
      bundleUrl: `${SITE_URL}leanpyter/`,
      init: { searchPath: DEFAULT_SEARCH_PATH },
      useCache: options.useCache ?? true,
      preload,
    },
    threadPort({
      siteUrl: SITE_URL,
      siteDir: site.dir,
      cacheDir: site.cacheDir,
      fetchLog: site.fetchLog,
      isolated: options.isolated ?? true,
      mock: { lean: MOCK_LEAN.version, githash: MOCK_LEAN.githash },
    }),
  );
  const sent: Message[] = [];
  const core = createCore({
    send: (m) => sent.push(m),
    session,
    preload,
    now: () => performance.now(),
    log: () => undefined,
  });
  const start = (msgType: string, content: JsonObject = {}) => {
    const request: Request = { header: header(msgType), content };
    const done = core
      .handle(request)
      .then(() =>
        sent.filter(
          (m) => "msg_id" in m.parent_header && m.parent_header.msg_id === request.header.msg_id,
        ),
      );
    return { header: request.header, done };
  };
  return {
    core,
    session,
    sent,
    request: (msgType, content) => start(msgType, content).done,
    start,
    dispose: () => core.dispose(),
  };
};

/** Messages of a type. */
export const ofType = (messages: readonly Message[], msgType: string): readonly Message[] =>
  messages.filter((m) => m.header.msg_type === msgType);

/** The one message of a type. */
export const only = (messages: readonly Message[], msgType: string): Message => {
  const found = ofType(messages, msgType);
  if (found.length !== 1)
    throw new Error(
      `expected one ${msgType}, got ${found.length}: ${JSON.stringify(messages.map((m) => m.header.msg_type))}`,
    );
  return found[0]!;
};

/** The text of a request's stream outputs on one stream. */
export const streamText = (messages: readonly Message[], name: string): string =>
  ofType(messages, "stream")
    .filter((m) => m.content["name"] === name)
    .map((m) => m.content["text"])
    .join("");

/** Waits a little. */
export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
