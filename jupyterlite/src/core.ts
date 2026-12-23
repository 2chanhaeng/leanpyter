/**
 * The kernel's request handling, independent of JupyterLite: turns Jupyter
 * requests into calls on a session and builds the messages that
 * `web/README.md` leaves to the frontend.
 *
 * Requests run one at a time, in the order they arrive.  An execution:
 *
 * 1. is aborted if an earlier one failed with `stop_on_error` while it was
 *    already queued, as ipykernel and the native kernel do;
 * 2. announces its code with `execute_input`;
 * 3. waits for Lean to boot and loads the packs of `Init` and the libraries
 *    its header imports, showing download progress in the cell;
 * 4. runs in Lean, forwarding streams as they come; error outputs are held
 *    back, because when Lean reports `metadata.leanpyter.missingModule` for a
 *    library with a pack that is not loaded yet, that pack is loaded and the
 *    cell runs again without showing the first attempt's error;
 * 5. ends with the `execute_reply` content and metadata Lean returned.
 *
 * Problems on the page (the bundle did not load, the runtime died, an
 * interrupt while waiting) become an `error` output and an error reply, so
 * they show in the notebook.
 */
import { withRequirements } from "./bundle/format.ts";
import { libraryOf } from "./bundle/packs.ts";
import { headerLibraries } from "./imports.ts";
import { messageOf, type JsonObject } from "./json.ts";
import {
  ABORTED_CONTENT,
  display,
  errorOutput,
  errorReplyContent,
  executeInput,
  executeReply,
  missingModule,
  parseCallReply,
  parseOutput,
  reply,
  replyType,
  status,
  stream,
  type ErrorFields,
  type Message,
  type Request,
} from "./messages.ts";
import {
  listNames,
  loadedText,
  progressText,
  sumAmounts,
  throttle,
  type Amount,
} from "./progress.ts";
import type { BundleInfo, CallKind, PackSummary } from "./protocol.ts";
import { isProblem, RUNTIME_TARGET, type Problem, type Session } from "./session.ts";
import { VERSION } from "./version.ts";

/** Error name of a cell stopped by an interrupt, as in the native kernel. */
const INTERRUPTED: ErrorFields = Object.freeze({
  ename: "Interrupted",
  evalue: "execution was interrupted",
  traceback: Object.freeze(["execution was interrupted"]),
});

/** Error names of problems found on the page. */
const PROBLEM_NAMES = Object.freeze({ failed: "KernelStartFailed", died: "KernelDied" } as const);

/** Error name of a reply Lean could not give. */
const KERNEL_ERROR = "KernelError";

/** Error name of a pack that did not load. */
const LOAD_ERROR = "LoadError";

/** Added to problems: what the user can do. */
const RESTART_ADVICE =
  "Restart the kernel to start a new Lean runtime. Definitions and imports of this session are lost.";

/** How often the progress display is updated, in milliseconds. */
const DISPLAY_INTERVAL_MS = 250;

/** `language_info` of `kernel_info_reply`, as `Leanpyter/Service/Notebook.lean` has it. */
const LANGUAGE_INFO = Object.freeze({
  name: "lean4",
  mimetype: "text/x-lean4",
  file_extension: ".lean",
  pygments_lexer: "lean4",
  codemirror_mode: "lean4",
});

/** Help links of `kernel_info_reply`. */
const HELP_LINKS = Object.freeze([
  Object.freeze({ text: "Lean documentation", url: "https://lean-lang.org/documentation/" }),
]);

/** What the core needs. */
export interface CoreOptions {
  readonly send: (message: Message) => void;
  readonly session: Session;
  /** Packs every execution and inspection waits for. */
  readonly preload: readonly string[];
  readonly now: () => number;
  readonly log?: (text: string) => void;
}

/** A kernel's request handling. */
export interface Core {
  /** Handles a request; resolves once its reply and `idle` status are sent. */
  readonly handle: (request: Request) => Promise<void>;
  /** Interrupts the running execution, or the wait before it. */
  readonly interrupt: () => void;
  readonly kernelInfo: () => Promise<JsonObject>;
  readonly dispose: () => void;
}

/** The reply and metadata of an execution, and Lean's execution count if Lean answered. */
interface Outcome {
  readonly content: JsonObject;
  readonly metadata: JsonObject;
  readonly leanCount?: number;
}

/** The `kernel_info_reply` content for a bundle, or for the problem that prevents it. */
export const kernelInfoContent = (bundle: BundleInfo | Problem): JsonObject => {
  const lean = isProblem(bundle) ? undefined : bundle.lean;
  return {
    status: "ok",
    protocol_version: "5.3",
    implementation: "leanpyter",
    implementation_version: VERSION,
    language_info: { ...LANGUAGE_INFO, version: lean?.version ?? "" },
    banner:
      lean === undefined
        ? `leanpyter ${VERSION} in the browser; the Lean bundle did not load: ${(bundle as Problem).message}`
        : `leanpyter ${VERSION} in the browser (Lean ${lean.version}, githash ${lean.githash})`,
    help_links: HELP_LINKS,
  };
};

/** The error fields of a problem found on the page. */
export const problemFields = (problem: Problem): ErrorFields => {
  const evalue =
    problem.kind === "died" ? `${problem.message}\n${RESTART_ADVICE}` : problem.message;
  return { ename: PROBLEM_NAMES[problem.kind], evalue, traceback: evalue.split("\n") };
};

/** The libraries an execution needs before it runs. */
export const librariesFor = (
  packs: ReadonlyMap<string, PackSummary>,
  preload: readonly string[],
  code: string,
): readonly string[] =>
  withRequirements(Object.fromEntries(packs), [...preload, ...headerLibraries(code)]);

/** The `execution_count` of a reply's content, if it has one. */
const countOf = (content: JsonObject): number | undefined =>
  typeof content["execution_count"] === "number" ? content["execution_count"] : undefined;

/** A value that marks a wait ended by an interrupt. */
const interruptMark = Symbol("interrupt");

/** Resolves with `promise`, or with `interruptMark` once `signal` aborts. */
const untilInterrupted = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof interruptMark> =>
  signal.aborted
    ? Promise.resolve(interruptMark)
    : Promise.race([
        promise,
        new Promise<typeof interruptMark>((resolve) =>
          signal.addEventListener("abort", () => resolve(interruptMark), { once: true }),
        ),
      ]);

/** Creates the request handling of a kernel on a session. */
export const createCore = (options: CoreOptions): Core => {
  const { send, session } = options;
  const log = options.log ?? ((text: string) => console.warn(text));
  let count = 0;
  let received = 0;
  let abortThrough = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let waiting: AbortController | undefined;
  let booted = false;
  void session.ready.then((r) => (booted = !isProblem(r)));

  /** Shows download progress in a cell, once there is any, and the result at the end. */
  const progressDisplay = (request: Request, silent: boolean) => {
    const displayId = crypto.randomUUID();
    let shown = false;
    const show = (text: string): void => {
      if (silent) return;
      send(display(request, shown, displayId, text));
      shown = true;
    };
    return {
      show: throttle(DISPLAY_INTERVAL_MS, options.now, show),
      finish: (text: string) => shown && show(text),
    };
  };

  /** Waits for `promise`, showing the progress of `targets` while it runs. */
  const withProgress = async <T>(
    request: Request,
    silent: boolean,
    signal: AbortSignal,
    what: string,
    amount: () => Amount,
    promise: Promise<T>,
  ): Promise<T | typeof interruptMark> => {
    const started = options.now();
    const shown = progressDisplay(request, silent);
    const stop = session.onProgress(() => shown.show(false, progressText(what, amount())));
    const result = await untilInterrupted(promise, signal);
    stop();
    shown.finish(
      result === interruptMark
        ? `leanpyter: interrupted while loading ${what}`
        : typeof result === "string" || isProblem(result)
          ? `leanpyter: could not load ${what}`
          : loadedText(what, amount(), (options.now() - started) / 1000),
    );
    return result;
  };

  /** Loads packs, showing their progress. */
  const loadPacks = (
    request: Request,
    silent: boolean,
    signal: AbortSignal,
    packs: ReadonlyMap<string, PackSummary>,
    names: readonly string[],
  ): Promise<string | Problem | undefined | typeof interruptMark> => {
    const missing = names.filter((name) => !session.isLoaded(name));
    if (missing.length === 0) return Promise.resolve(undefined);
    const amount = (): Amount =>
      sumAmounts(
        missing.map((name) => {
          const stored = packs.get(name)?.storedBytes ?? 0;
          return session.isLoaded(name)
            ? { doneBytes: stored, totalBytes: stored }
            : (session.progress(name) ?? { doneBytes: 0, totalBytes: stored });
        }),
      );
    return withProgress(request, silent, signal, listNames(missing), amount, session.load(missing));
  };

  /** Runs an execution until Lean gives a reply that needs no other pack. */
  const runExecution = async (
    request: Request,
    silent: boolean,
    predicted: number,
    signal: AbortSignal,
  ): Promise<Outcome> => {
    const code = typeof request.content["code"] === "string" ? request.content["code"] : "";
    /** An outcome for an error found on the page. */
    const pageError = (fields: ErrorFields, leanCount?: number): Outcome => {
      if (!silent) send(errorOutput(request, fields));
      return {
        content: errorReplyContent(leanCount ?? predicted, fields),
        metadata: {},
        ...(leanCount === undefined ? {} : { leanCount }),
      };
    };
    const ready = await withProgress(
      request,
      silent,
      signal,
      "the Lean runtime",
      () => session.progress(RUNTIME_TARGET) ?? { doneBytes: 0, totalBytes: 0 },
      session.ready,
    );
    if (ready === interruptMark) return pageError(INTERRUPTED);
    if (isProblem(ready)) return pageError(problemFields(ready));
    const bundle = await session.bundle;
    if (isProblem(bundle)) return pageError(problemFields(bundle));
    const packs = new Map(bundle.packs.map((p) => [p.name, p]));
    const attempted = new Set(librariesFor(packs, options.preload, code));
    const loaded = await loadPacks(request, silent, signal, packs, [...attempted]);
    if (loaded === interruptMark) return pageError(INTERRUPTED);
    if (isProblem(loaded)) return pageError(problemFields(loaded));
    if (loaded !== undefined)
      return pageError({ ename: LOAD_ERROR, evalue: loaded, traceback: [loaded] });
    let leanCount: number | undefined;
    for (;;) {
      if (signal.aborted) return pageError(INTERRUPTED, leanCount);
      const held: ErrorFields[] = [];
      const result = await session.call("execute", JSON.stringify(request.content), (text) => {
        const output = parseOutput(text);
        if (output === undefined)
          log(`leanpyter: dropped an unreadable output: ${text.slice(0, 200)}`);
        else if (output.type === "error")
          held.push({ ename: output.ename, evalue: output.evalue, traceback: output.traceback });
        else send(stream(request, output.name, output.text));
      });
      const release = (): void => held.forEach((fields) => send(errorOutput(request, fields)));
      if (isProblem(result)) {
        release();
        return pageError(problemFields(result), leanCount);
      }
      const parsed = parseCallReply(result);
      if (!parsed.ok) {
        release();
        return pageError(
          { ename: KERNEL_ERROR, evalue: parsed.error, traceback: [parsed.error] },
          leanCount,
        );
      }
      leanCount = countOf(parsed.content) ?? leanCount;
      const missing = missingModule(parsed.metadata);
      const library = missing === undefined ? undefined : libraryOf(missing);
      if (library !== undefined && packs.has(library) && !attempted.has(library)) {
        const more = withRequirements(Object.fromEntries(packs), [library]).filter(
          (n) => !attempted.has(n),
        );
        more.forEach((n) => attempted.add(n));
        const retried = await loadPacks(request, silent, signal, packs, more);
        if (retried === undefined) continue;
        if (retried === interruptMark) return pageError(INTERRUPTED, leanCount);
        if (!silent)
          send(
            stream(
              request,
              "stderr",
              `leanpyter: could not load ${library}: ${isProblem(retried) ? retried.message : retried}\n`,
            ),
          );
      } else if (library !== undefined && !packs.has(library) && !silent) {
        const available = [...packs.keys()].sort();
        send(
          stream(
            request,
            "stderr",
            `leanpyter: this site's Lean bundle has no pack for ${library}` +
              (available.length === 0 ? ".\n" : `; it has ${listNames(available)}.\n`),
          ),
        );
      }
      release();
      return {
        content: parsed.content,
        metadata: parsed.metadata,
        ...(leanCount === undefined ? {} : { leanCount }),
      };
    }
  };

  const execute = async (request: Request, seq: number): Promise<void> => {
    const content = request.content;
    const silent = content["silent"] === true;
    const storeHistory = content["store_history"] !== false;
    const stopOnError = content["stop_on_error"] !== false;
    if (seq <= abortThrough) {
      send(executeReply(request, ABORTED_CONTENT));
      return;
    }
    const code = typeof content["code"] === "string" ? content["code"] : "";
    const predicted = storeHistory && !silent ? count + 1 : count;
    if (!silent) send(executeInput(request, code, predicted));
    const controller = new AbortController();
    waiting = controller;
    const outcome = await runExecution(request, silent, predicted, controller.signal).finally(
      () => {
        waiting = undefined;
      },
    );
    count = outcome.leanCount ?? count;
    if (outcome.content["status"] !== "ok" && stopOnError && !silent) abortThrough = received;
    send(executeReply(request, outcome.content, outcome.metadata));
  };

  /** Completion and inspection: Lean elaborates the cell on what is loaded. */
  const speculate = async (request: Request, kind: CallKind): Promise<JsonObject> => {
    const ready = await session.ready;
    const bundle = await session.bundle;
    const problem = isProblem(ready) ? ready : isProblem(bundle) ? bundle : undefined;
    if (problem !== undefined) return { status: "error", ...problemFields(problem) };
    const packs = new Map((bundle as BundleInfo).packs.map((p) => [p.name, p]));
    await session.load(withRequirements(Object.fromEntries(packs), options.preload));
    const result = await session.call(kind, JSON.stringify(request.content), () => undefined);
    if (isProblem(result)) return { status: "error", ...problemFields(result) };
    const parsed = parseCallReply(result);
    return parsed.ok
      ? parsed.content
      : { status: "error", ename: KERNEL_ERROR, evalue: parsed.error, traceback: [] };
  };

  const isComplete = async (request: Request): Promise<JsonObject> => {
    if (!booted) return { status: "unknown" };
    const result = await session.call(
      "is_complete",
      JSON.stringify(request.content),
      () => undefined,
    );
    const parsed = isProblem(result) ? undefined : parseCallReply(result);
    return parsed?.ok === true ? parsed.content : { status: "unknown" };
  };

  const kernelInfo = async (): Promise<JsonObject> => kernelInfoContent(await session.bundle);

  const answer = (request: Request, content: JsonObject): void =>
    send(reply(request, "shell", replyType(request.header.msg_type), content));

  const dispatch = async (request: Request, seq: number): Promise<void> => {
    const type = request.header.msg_type;
    send(status(request, "busy"));
    try {
      switch (type) {
        case "kernel_info_request":
          answer(request, await kernelInfo());
          break;
        case "execute_request":
          await execute(request, seq);
          break;
        case "complete_request":
          answer(request, await speculate(request, "complete"));
          break;
        case "inspect_request":
          answer(request, await speculate(request, "inspect"));
          break;
        case "is_complete_request":
          answer(request, await isComplete(request));
          break;
        case "comm_info_request":
          answer(request, { status: "ok", comms: {} });
          break;
        case "history_request":
          answer(request, { status: "ok", history: [] });
          break;
        case "comm_open":
          send(
            reply(request, "iopub", "comm_close", {
              comm_id: request.content["comm_id"] ?? "",
              data: {},
            }),
          );
          break;
      }
    } catch (error) {
      log(`leanpyter: ${type} failed: ${messageOf(error)}`);
      if (type.endsWith("_request")) {
        answer(request, {
          status: "error",
          ename: KERNEL_ERROR,
          evalue: messageOf(error),
          traceback: [],
        });
      }
    } finally {
      send(status(request, "idle"));
    }
  };

  const interrupt = (): void => {
    if (!session.interrupt()) waiting?.abort();
  };

  return {
    handle: (request) => {
      switch (request.header.msg_type) {
        case "interrupt_request":
          interrupt();
          send(reply(request, "control", "interrupt_reply", { status: "ok" }));
          return Promise.resolve();
        case "input_reply":
          return Promise.resolve();
      }
      const seq = ++received;
      const run = queue.then(() => dispatch(request, seq));
      queue = run.catch(() => undefined);
      return run;
    },
    interrupt,
    kernelInfo,
    dispose: () => session.terminate(),
  };
};
