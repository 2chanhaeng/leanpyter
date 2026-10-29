import * as vscode from "vscode";

/** The notebook type of _.ipynb_ files, registered by VS Code's `ipynb` extension. */
export const notebookType = "jupyter-notebook";

/** The language of Lean cells. */
export const cellLanguage = "lean4";

/** Ends the execution of a cell with an error output. */
const failCell =
  (controller: vscode.NotebookController) =>
  (cell: vscode.NotebookCell): void => {
    const execution = controller.createNotebookCellExecution(cell);
    execution.start(Date.now());
    void execution.replaceOutput(
      new vscode.NotebookCellOutput([
        vscode.NotebookCellOutputItem.error(new Error("leanpyter: execution is not implemented")),
      ]),
    );
    execution.end(false, Date.now());
  };

/** Registers the Lean notebook controller. */
export const activate = (context: vscode.ExtensionContext): void => {
  const controller = vscode.notebooks.createNotebookController(
    "leanpyter",
    notebookType,
    "Lean 4 (leanpyter)",
  );
  controller.supportedLanguages = [cellLanguage];
  controller.supportsExecutionOrder = true;
  controller.executeHandler = (cells) => cells.forEach(failCell(controller));
  context.subscriptions.push(controller);
};
