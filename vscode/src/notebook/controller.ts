/** Notebook controllers that run Lean cells on a kernelspec. */
import * as vscode from "vscode";
import type { Kernelspec } from "../jupyter/kernelspec.ts";
import type { Message } from "../jupyter/wire.ts";
import { notebookKernel, type Log, type NotebookKernel } from "./notebookKernel.ts";

/** The notebook type of _.ipynb_ files, registered by VS Code's `ipynb` extension. */
export const notebookType = "jupyter-notebook";

/** The language of Lean cells. */
export const cellLanguage = "lean4";

/** The controller identifier for a kernelspec. */
export const controllerId = (spec: Kernelspec): string => `leanpyter-${spec.name}`;

/** A controller running cells on one kernelspec, with a kernel per notebook. */
export interface LeanController extends vscode.Disposable {
  readonly spec: Kernelspec;
  readonly controller: vscode.NotebookController;
  /** The kernel of a notebook that selected this controller, if any. */
  readonly kernelOf: (notebook: vscode.NotebookDocument) => NotebookKernel | undefined;
}

/** What controllers report to the rest of the extension. */
export interface ControllerHooks {
  readonly log: Log;
  /** Called with each cell's execute reply, or `undefined` if there was none, and its code. */
  readonly onExecuted?: (
    cell: vscode.NotebookCell,
    reply: Message | undefined,
    code: string,
  ) => void;
}

/** The kernelspec name a notebook was saved with, if any. */
const savedKernelName = (notebook: vscode.NotebookDocument): unknown =>
  (notebook.metadata["metadata"] as { kernelspec?: { name?: unknown } } | undefined)?.kernelspec
    ?.name;

/** Creates the controller of a kernelspec. */
export const createController = (spec: Kernelspec, hooks: ControllerHooks): LeanController => {
  const controller = vscode.notebooks.createNotebookController(
    controllerId(spec),
    notebookType,
    spec.displayName,
  );
  controller.description = "leanpyter";
  controller.detail = spec.dir;
  controller.supportedLanguages = [cellLanguage];
  controller.supportsExecutionOrder = true;

  const kernels = new Map<vscode.NotebookDocument, NotebookKernel>();
  const kernelFor = (notebook: vscode.NotebookDocument): NotebookKernel => {
    const existing = kernels.get(notebook);
    if (existing !== undefined) return existing;
    const created = notebookKernel({
      spec,
      notebook,
      controller,
      log: hooks.log,
      onExecuted: (cell, reply, code) => hooks.onExecuted?.(cell, reply, code),
    });
    kernels.set(notebook, created);
    return created;
  };
  const release = (notebook: vscode.NotebookDocument): Promise<void> => {
    const kernel = kernels.get(notebook);
    kernels.delete(notebook);
    return kernel?.shutdown() ?? Promise.resolve();
  };
  const updateAffinity = (notebook: vscode.NotebookDocument): void => {
    if (notebook.notebookType === notebookType && savedKernelName(notebook) === spec.name) {
      controller.updateNotebookAffinity(notebook, vscode.NotebookControllerAffinity.Preferred);
    }
  };

  controller.executeHandler = (cells, notebook) => kernelFor(notebook).execute(cells);
  controller.interruptHandler = (notebook) => kernels.get(notebook)?.interrupt();
  const subscriptions = [
    controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
      // Started right away so completion and hover work before the first execution.
      if (selected)
        kernelFor(notebook)
          .kernel()
          .catch(() => undefined);
      else void release(notebook);
    }),
    vscode.workspace.onDidCloseNotebookDocument((notebook) => void release(notebook)),
    vscode.workspace.onDidOpenNotebookDocument(updateAffinity),
  ];
  vscode.workspace.notebookDocuments.forEach(updateAffinity);

  return {
    spec,
    controller,
    kernelOf: (notebook) => kernels.get(notebook),
    dispose: () => {
      [...kernels.keys()].forEach((notebook) => void release(notebook));
      subscriptions.forEach((s) => s.dispose());
      controller.dispose();
    },
  };
};
