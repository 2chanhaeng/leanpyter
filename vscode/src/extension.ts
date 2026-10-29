import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { serialized } from "./jupyter/async.ts";
import type { Message } from "./jupyter/wire.ts";
import { createController, notebookType, type LeanController } from "./notebook/controller.ts";
import { cellDiagnostics } from "./notebook/diagnostics.ts";
import {
  cellSelector,
  completionProvider,
  editingRequests,
  hoverProvider,
} from "./notebook/editing.ts";
import { selectEnvironment } from "./notebook/environments.ts";
import { goalView, type GoalView } from "./notebook/goals.ts";
import { isLeanNotebook, kernelspecs, noKernelspecMessage } from "./notebook/kernelspecs.ts";
import type { Log, NotebookKernel } from "./notebook/notebookKernel.ts";

/** What the extension exposes to its tests. */
export interface Api {
  readonly goalView: Pick<GoalView, "state">;
}

/** The notebook holding a cell document. */
const notebookOf = (document: vscode.TextDocument): vscode.NotebookDocument | undefined =>
  vscode.workspace.notebookDocuments.find((n) => n.getCells().some((c) => c.document === document));

/** Registers the controllers, editing features, and commands. */
export const activate = async (context: vscode.ExtensionContext): Promise<Api> => {
  const channel = vscode.window.createOutputChannel("leanpyter", { log: true });
  const log: Log = (text) => channel.info(text.trimEnd());
  let controllers: readonly LeanController[] = [];

  /** The Lean kernel of a notebook, if it selected one of the controllers. */
  const kernelOf = (notebook: vscode.NotebookDocument): NotebookKernel | undefined =>
    controllers.map((c) => c.kernelOf(notebook)).find((k) => k !== undefined);
  const request = editingRequests(async (document) => {
    const notebook = notebookOf(document);
    const kernel = notebook && kernelOf(notebook);
    if (kernel === undefined) return undefined;
    return kernel.busy() ? "busy" : kernel.kernel().catch(() => undefined);
  });
  const diagnostics = cellDiagnostics();
  const goals = goalView(context.extensionUri, request);
  const onExecuted = (cell: vscode.NotebookCell, reply: Message | undefined, code: string) => {
    diagnostics.update(cell, reply, code);
    goals.refresh();
  };

  let warned = false;

  /**
   * Replaces the controllers of kernelspecs that changed or went away, and
   * says how to install a kernelspec if there is none for an open Lean
   * notebook.
   */
  const refresh = serialized(async (): Promise<void> => {
    const specs = await kernelspecs(log);
    const kept = controllers.filter((c) => specs.some((s) => isDeepStrictEqual(s, c.spec)));
    controllers.filter((c) => !kept.includes(c)).forEach((c) => c.dispose());
    const added = specs
      .filter((s) => !kept.some((c) => isDeepStrictEqual(c.spec, s)))
      .map((s) => createController(s, { log, onExecuted }));
    controllers = [...kept, ...added];
    if (specs.length > 0) warned = false;
    else if (!warned && vscode.workspace.notebookDocuments.some(isLeanNotebook)) {
      warned = true;
      void vscode.window.showWarningMessage(noKernelspecMessage);
    }
  });

  /** The active notebook and its Lean kernel, if it has one. */
  const active = (): { notebook: vscode.NotebookDocument; kernel: NotebookKernel } | undefined => {
    const notebook = vscode.window.activeNotebookEditor?.notebook;
    const kernel = notebook && kernelOf(notebook);
    return notebook && kernel ? { notebook, kernel } : undefined;
  };

  context.subscriptions.push(
    channel,
    diagnostics,
    goals,
    vscode.languages.registerCompletionItemProvider(cellSelector, completionProvider(request), "."),
    vscode.languages.registerHoverProvider(cellSelector, hoverProvider(request)),
    vscode.commands.registerCommand("leanpyter.refreshKernelspecs", refresh),
    vscode.commands.registerCommand("leanpyter.restartKernel", () => active()?.kernel.restart()),
    vscode.commands.registerCommand("leanpyter.interruptKernel", () =>
      active()?.kernel.interrupt(),
    ),
    vscode.commands.registerCommand("leanpyter.selectEnvironment", () => {
      const target = active();
      return target && selectEnvironment(target.notebook, target.kernel);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("leanpyter.kernelspec")) void refresh();
    }),
    // Kernelspecs installed while VS Code runs are found when a notebook opens.
    vscode.workspace.onDidOpenNotebookDocument((notebook) => {
      if (notebook.notebookType === notebookType) void refresh();
    }),
    { dispose: () => controllers.forEach((c) => c.dispose()) },
  );
  await refresh();
  return { goalView: goals };
};
