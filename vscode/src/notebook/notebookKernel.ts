/**
 * The kernel of one notebook and the queue of its cell executions.  Cells run
 * one at a time.  A cell that fails or is interrupted aborts the cells queued
 * behind it, as the kernel's `stop_on_error` does for the requests queued on
 * its socket.
 */
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { deferred, handled, type Deferred } from "../jupyter/async.ts";
import type { Kernelspec } from "../jupyter/kernelspec.ts";
import { startKernel, type Kernel } from "../jupyter/session.ts";
import type { JsonObject, Message } from "../jupyter/wire.ts";
import { clientErrorOutput, outputWriter } from "./outputs.ts";

/** Writes a line to the extension's log. */
export type Log = (text: string) => void;

/** What a notebook kernel needs to know. */
export interface NotebookKernelOptions {
  readonly spec: Kernelspec;
  readonly notebook: vscode.NotebookDocument;
  readonly controller: vscode.NotebookController;
  readonly log: Log;
  /** Called with each cell's execute reply, or `undefined` if there was none, and its code. */
  readonly onExecuted?: (
    cell: vscode.NotebookCell,
    reply: Message | undefined,
    code: string,
  ) => void;
}

/** The kernel of one notebook. */
export interface NotebookKernel {
  /** Queues cells; resolves when they have run or were aborted. */
  readonly execute: (cells: readonly vscode.NotebookCell[]) => Promise<void>;
  readonly interrupt: () => Promise<void>;
  /** Aborts the queued cells and replaces the kernel process with a new one. */
  readonly restart: () => Promise<void>;
  /** Aborts the queued cells and shuts the kernel down. */
  readonly shutdown: () => Promise<void>;
  /** The running kernel, started if needed. */
  readonly kernel: () => Promise<Kernel>;
  /** Whether cells are running or queued. */
  readonly busy: () => boolean;
}

/** A cell waiting for its turn. */
interface Queued {
  readonly cell: vscode.NotebookCell;
  readonly execution: vscode.NotebookCellExecution;
  readonly done: Deferred<void>;
}

/** The content of an `execute_request` for a cell. */
export const executeContent = (code: string): JsonObject => ({
  code,
  silent: false,
  store_history: true,
  user_expressions: {},
  allow_stdin: false,
  stop_on_error: true,
});

/**
 * The working directory of a notebook's kernel, where it looks for a Lake
 * project: the notebook's directory, else its workspace folder, else home.
 */
export const kernelCwd = (notebook: vscode.NotebookDocument): string =>
  notebook.uri.scheme === "file"
    ? path.dirname(notebook.uri.fsPath)
    : ((vscode.workspace.getWorkspaceFolder(notebook.uri) ?? vscode.workspace.workspaceFolders?.[0])
        ?.uri.fsPath ?? os.homedir());

/**
 * Records the kernelspec and the kernel's `language_info` in the notebook's
 * metadata, as Jupyter does, unless they are already there.
 */
const writeMetadata = async (
  notebook: vscode.NotebookDocument,
  spec: Kernelspec,
  info: JsonObject,
): Promise<void> => {
  const ipynb = (notebook.metadata["metadata"] ?? {}) as JsonObject;
  const kernelspec = { name: spec.name, display_name: spec.displayName, language: spec.language };
  const languageInfo = info["language_info"] ?? ipynb["language_info"];
  if (
    isDeepStrictEqual(ipynb["kernelspec"], kernelspec) &&
    isDeepStrictEqual(ipynb["language_info"], languageInfo)
  ) {
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  edit.set(notebook.uri, [
    vscode.NotebookEdit.updateNotebookMetadata({
      ...notebook.metadata,
      metadata: { ...ipynb, kernelspec, language_info: languageInfo },
    }),
  ]);
  await vscode.workspace.applyEdit(edit);
};

/** Creates the kernel of a notebook; the process starts on first use. */
export const notebookKernel = (options: NotebookKernelOptions): NotebookKernel => {
  const { spec, notebook, controller, log } = options;
  const state: { started?: Promise<Kernel>; kernel?: Kernel; running: boolean } = {
    running: false,
  };
  const queue: Queued[] = [];
  /** Why kernels the client stopped went away, for the cells they were running. */
  const stopped = new WeakMap<Kernel, string>();

  const start = (): Promise<Kernel> => {
    if (state.started !== undefined) return state.started;
    const started = startKernel(spec, { cwd: kernelCwd(notebook), log }).then((kernel) => {
      state.kernel = kernel;
      void kernel.exited.then(({ code, signal }) => {
        log(`kernel ${spec.name} exited (code ${code}, signal ${signal})`);
        if (state.kernel !== kernel) return;
        state.kernel = undefined;
        state.started = undefined;
        void vscode.window.showWarningMessage(
          `The ${spec.displayName} kernel exited; it starts again on the next execution.`,
        );
      });
      void writeMetadata(notebook, spec, kernel.info);
      return kernel;
    });
    state.started = handled(started);
    started.catch((error: unknown) => {
      log(`kernel ${spec.name} failed to start: ${(error as Error).message}`);
      if (state.started === started) state.started = undefined;
    });
    return started;
  };

  /** Takes the kernel away from the notebook so it can be stopped on purpose. */
  const detach = async (reason: string): Promise<Kernel | undefined> => {
    const kernel = state.kernel ?? (await state.started?.catch(() => undefined));
    state.kernel = undefined;
    state.started = undefined;
    if (kernel !== undefined) stopped.set(kernel, reason);
    return kernel;
  };

  const abortQueued = (): void => {
    queue.splice(0).forEach(({ execution, done }) => {
      execution.end(undefined);
      done.resolve();
    });
  };

  /** Runs one cell; whether it succeeded. */
  const run = async ({ cell, execution }: Queued): Promise<boolean> => {
    execution.start(Date.now());
    await execution.clearOutput();
    const writer = outputWriter(execution);
    const code = cell.document.getText();
    const kernel = await start().catch((error: unknown) => error as Error);
    try {
      if (kernel instanceof Error) throw kernel;
      const request = kernel.request(
        "shell",
        "execute_request",
        executeContent(code),
        writer.write,
      );
      const [reply] = await Promise.all([request.reply, request.idle]);
      await writer.flush();
      const { status, execution_count: count } = reply.content;
      if (typeof count === "number" && status !== "aborted") execution.executionOrder = count;
      execution.end(status === "ok" ? true : status === "aborted" ? undefined : false, Date.now());
      options.onExecuted?.(cell, reply, code);
      return status === "ok";
    } catch (error) {
      await writer.flush();
      const reason = kernel instanceof Error ? undefined : stopped.get(kernel);
      await execution.appendOutput(clientErrorOutput(reason ?? error));
      execution.end(false, Date.now());
      options.onExecuted?.(cell, undefined, code);
      return false;
    }
  };

  const drain = async (): Promise<void> => {
    if (state.running) return;
    state.running = true;
    try {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        const ok = await run(next);
        next.done.resolve();
        if (!ok) abortQueued();
      }
    } finally {
      state.running = false;
    }
  };

  return {
    execute: async (cells) => {
      const queued = cells.map((cell) => ({
        cell,
        execution: controller.createNotebookCellExecution(cell),
        done: deferred<void>(),
      }));
      queue.push(...queued);
      void drain();
      await Promise.all(queued.map(({ done }) => done.promise));
    },
    interrupt: async () => {
      await state.kernel?.interrupt();
    },
    restart: async () => {
      abortQueued();
      await (await detach("the kernel was restarted"))?.shutdown(true);
      await start();
    },
    shutdown: async () => {
      abortQueued();
      await (await detach("the kernel was shut down"))?.shutdown();
    },
    kernel: start,
    busy: () => state.running || queue.length > 0,
  };
};
