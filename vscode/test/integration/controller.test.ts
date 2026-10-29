import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { openNotebook, outputText, removeNotebooks, runCells, selectKernel } from "./notebook.ts";

suite("controller", () => {
  teardown(() => vscode.commands.executeCommand("workbench.action.closeAllEditors"));
  suiteTeardown(removeNotebooks);

  test("cells of a Lean notebook are Lean 4", async () => {
    const editor = await openNotebook(["#eval 1"]);
    assert.equal(editor.notebook.cellAt(0).document.languageId, "lean4");
  });

  test("execution reports an error", async () => {
    const editor = await openNotebook(["#eval 1"]);
    await selectKernel(editor, "leanpyter");
    await runCells(editor, 0);
    const cell = editor.notebook.cellAt(0);
    assert.equal(cell.executionSummary?.success, false);
    assert.match(outputText(cell, "application/vnd.code.notebook.error"), /not implemented/);
  });
});
