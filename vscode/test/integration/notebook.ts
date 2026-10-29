import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

/** The identifier of the extension under test. */
export const extensionId = "leanpyter.leanpyter";

/** The controller of the kernelspec written by the global setup. */
export const testController = "leanpyter-leanpyter";

/** MIME types of the outputs VS Code renders itself. */
export const mimes = {
  stdout: "application/vnd.code.notebook.stdout",
  stderr: "application/vnd.code.notebook.stderr",
  error: "application/vnd.code.notebook.error",
} as const;

/** The JSON of a Lean notebook with the given code cells. */
export const ipynb = (cells: readonly string[]): string =>
  JSON.stringify({
    cells: cells.map((source) => ({
      cell_type: "code",
      source,
      metadata: {},
      outputs: [],
      execution_count: null,
    })),
    metadata: { language_info: { name: "lean4" } },
    nbformat: 4,
    nbformat_minor: 5,
  });

/** Temporary directories holding the notebooks of the tests. */
const notebookDirs: string[] = [];

/** Writes a notebook into a fresh temporary directory and shows it. */
export const openNotebook = async (cells: readonly string[]): Promise<vscode.NotebookEditor> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "leanpyter-test-"));
  notebookDirs.push(dir);
  const file = path.join(dir, "test.ipynb");
  await fs.writeFile(file, ipynb(cells));
  const notebook = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file));
  return vscode.window.showNotebookDocument(notebook);
};

/** Removes the notebooks written by `openNotebook`. */
export const removeNotebooks = async (): Promise<void> => {
  await Promise.all(
    notebookDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
};

/** Saves and closes every notebook, so no dialog asks about unsaved changes. */
export const closeNotebooks = async (): Promise<void> => {
  await Promise.all(
    vscode.workspace.notebookDocuments.filter((n) => n.isDirty).map((n) => n.save()),
  );
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
};

/** Selects one of the extension's controllers for a notebook editor. */
export const selectKernel = async (editor: vscode.NotebookEditor, id: string): Promise<void> => {
  await vscode.commands.executeCommand("notebook.selectKernel", {
    notebookEditor: editor,
    id,
    extension: extensionId,
  });
};

/** Executes the cells `start` to `end` (exclusive) and waits for the handler. */
export const runCells = async (
  editor: vscode.NotebookEditor,
  start: number,
  end: number = start + 1,
): Promise<void> => {
  await vscode.commands.executeCommand("notebook.cell.execute", {
    ranges: [{ start, end }],
    document: editor.notebook.uri,
  });
};

/** The text of every output item of a cell with the given MIME type. */
export const outputText = (cell: vscode.NotebookCell, mime: string): string =>
  cell.outputs
    .flatMap((output) => output.items)
    .filter((item) => item.mime === mime)
    .map((item) => new TextDecoder().decode(item.data))
    .join("");

/** The error output of a cell, if it has one. */
export const errorOf = (
  cell: vscode.NotebookCell,
): { name: string; message: string; stack?: string } | undefined => {
  const text = outputText(cell, mimes.error);
  return text ? JSON.parse(text) : undefined;
};

/** Polls `condition` every 50 ms until it holds or `timeoutMs` passes. */
export const waitFor = async (
  condition: () => boolean,
  timeoutMs: number = 30_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
