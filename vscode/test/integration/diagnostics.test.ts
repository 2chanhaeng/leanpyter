import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import {
  closeNotebooks,
  openNotebook,
  removeNotebooks,
  runCells,
  selectKernel,
  testController,
  waitFor,
} from "./notebook.ts";

suite("diagnostics", () => {
  teardown(closeNotebooks);
  suiteTeardown(removeNotebooks);

  test("messages are marked in the cell until it is edited", async () => {
    const editor = await openNotebook(['def bad : Nat := "no"\n#check 𝔽x', "#eval 1"]);
    await selectKernel(editor, testController);
    await runCells(editor, 0);
    const cell = editor.notebook.cellAt(0);
    const [mismatch, unknown] = vscode.languages.getDiagnostics(cell.document.uri);
    assert.equal(mismatch?.severity, vscode.DiagnosticSeverity.Error);
    assert.deepEqual(mismatch?.range, new vscode.Range(0, 17, 0, 21));
    assert.match(mismatch?.message ?? "", /^Type mismatch/);
    assert.deepEqual(unknown?.range, new vscode.Range(1, 7, 1, 10));

    const edit = new vscode.WorkspaceEdit();
    edit.insert(cell.document.uri, new vscode.Position(1, 0), "-- ");
    await vscode.workspace.applyEdit(edit);
    await waitFor(() => vscode.languages.getDiagnostics(cell.document.uri).length === 0);
  });

  test("information messages are marked as information", async () => {
    const editor = await openNotebook(["#eval 1"]);
    await selectKernel(editor, testController);
    await runCells(editor, 0);
    const [info] = vscode.languages.getDiagnostics(editor.notebook.cellAt(0).document.uri);
    assert.equal(info?.severity, vscode.DiagnosticSeverity.Information);
    assert.equal(info?.message, "1");
  });
});
