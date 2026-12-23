/**
 * Running a built JupyterLite site in headless Firefox: serves the site with
 * the isolation headers (_scripts/serve.ts_), starts Firefox with a throwaway
 * profile, and drives it over WebDriver BiDi, which Firefox has built in, so
 * no driver is needed.  Everything started is stopped at the end.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:net";
import * as path from "node:path";
import { removeTempDirs, tempDir } from "../support/bundle.ts";

/** Where Firefox usually is on macOS; elsewhere `firefox` on the PATH. */
export const DEFAULT_FIREFOX =
  process.platform === "darwin" ? "/Applications/Firefox.app/Contents/MacOS/firefox" : "firefox";

/** Preferences of the throwaway profile. */
const PREFERENCES = Object.freeze([
  ["browser.shell.checkDefaultBrowser", false],
  ["datareporting.policy.dataSubmissionEnabled", false],
  ["browser.aboutwelcome.enabled", false],
  ["app.update.disabledForTesting", true],
] as const);

/** The JupyterLab page of a site. */
const LAB_PAGE = "lab/index.html";

/** A page in Firefox. */
export interface Page {
  /** Evaluates a script that resolves with JSON text, and parses that. */
  readonly evaluate: (script: string) => Promise<unknown>;
  /** Loads the JupyterLab page again, as a new visit does. */
  readonly reload: () => Promise<void>;
  /** Console messages of the page and its workers so far. */
  readonly console: () => readonly string[];
  /** The process id of Firefox. */
  readonly pid: number;
}

/** A free TCP port on 127.0.0.1. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });

/** Resolves with the first line of a process's output matching a pattern. */
const waitForLine = (child: ChildProcess, pattern: RegExp): Promise<string> =>
  new Promise((resolve, reject) => {
    const check = (chunk: Buffer): void => {
      const line = chunk
        .toString()
        .split("\n")
        .find((l) => pattern.test(l));
      if (line !== undefined) resolve(line);
    };
    child.stdout?.on("data", check);
    child.stderr?.on("data", check);
    child.once("exit", (code) =>
      reject(new Error(`process exited with ${code} before printing ${pattern}`)),
    );
  });

/** What a BiDi message may hold. */
interface BidiMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: { readonly level?: string; readonly text?: string };
  readonly result?: unknown;
  readonly error?: string;
  readonly message?: string;
}

/** A minimal WebDriver BiDi client; `onEvent` gets the events. */
const connectBidi = async (url: string, onEvent: (message: BidiMessage) => void) => {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error(`cannot connect to ${url}`));
  });
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as BidiMessage;
    if (message.id === undefined) {
      onEvent(message);
      return;
    }
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    if (message.error !== undefined)
      waiter.reject(new Error(`${message.error}: ${message.message}`));
    else waiter.resolve(message.result);
  };
  const send = <T>(method: string, params: object): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => socket.close() };
};

/**
 * Serves `site`, opens its JupyterLab page in headless Firefox, and runs
 * `use` on it.  Gives up after `timeoutMs`.
 */
export const withFirefox = async <T>(
  options: { readonly site: string; readonly firefox: string; readonly timeoutMs: number },
  use: (page: Page) => Promise<T>,
): Promise<T> => {
  const children: ChildProcess[] = [];
  const stop = (): void => children.forEach((c) => c.kill());
  const timer = setTimeout(() => {
    console.error(`timed out after ${options.timeoutMs} ms`);
    stop();
    process.exit(1);
  }, options.timeoutMs);
  const interrupted = (): void => {
    stop();
    process.exit(130);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const httpPort = await freePort();
    const server = spawn(
      process.execPath,
      [
        new URL("../../scripts/serve.ts", import.meta.url).pathname,
        path.resolve(options.site),
        "--port",
        String(httpPort),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(server);
    await waitForLine(server, /serving/);

    const profile = await tempDir("firefox");
    await fs.writeFile(
      path.join(profile, "user.js"),
      PREFERENCES.map(
        ([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
      ).join("\n"),
    );
    const bidiPort = await freePort();
    const firefox = spawn(
      options.firefox,
      [
        "--headless",
        "--no-remote",
        "--profile",
        profile,
        "--remote-debugging-port",
        String(bidiPort),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(firefox);
    await waitForLine(firefox, /WebDriver BiDi listening/);

    const logs: string[] = [];
    const bidi = await connectBidi(`ws://127.0.0.1:${bidiPort}/session`, (message) => {
      if (message.method === "log.entryAdded")
        logs.push(`${message.params?.level ?? "?"}: ${message.params?.text ?? ""}`);
    });
    await bidi.send("session.new", { capabilities: {} });
    await bidi.send("session.subscribe", { events: ["log.entryAdded"] });
    const tree = await bidi.send<{ contexts: { context: string }[] }>(
      "browsingContext.getTree",
      {},
    );
    const context = tree.contexts[0]!.context;
    const reload = async (): Promise<void> => {
      await bidi.send("browsingContext.navigate", {
        context,
        url: `http://localhost:${httpPort}/${LAB_PAGE}`,
        wait: "complete",
      });
    };
    await reload();
    const evaluate = async (script: string): Promise<unknown> => {
      const evaluated = await bidi.send<{
        type: string;
        result?: { value?: string };
        exceptionDetails?: { text?: string };
      }>("script.evaluate", { expression: script, target: { context }, awaitPromise: true });
      if (evaluated.type !== "success")
        throw new Error(`page script failed: ${JSON.stringify(evaluated.exceptionDetails)}`);
      return JSON.parse(evaluated.result!.value!);
    };
    const result = await use({ evaluate, reload, console: () => [...logs], pid: firefox.pid ?? 0 });
    bidi.close();
    return result;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    stop();
    await removeTempDirs();
  }
};
