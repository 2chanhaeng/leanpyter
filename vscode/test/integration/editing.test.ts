import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import type { Api } from "../../src/extension.ts";
import {
  closeNotebooks,
  extensionId,
  openNotebook,
  removeNotebooks,
  runCells,
  selectKernel,
  testController,
  waitFor,
} from "./notebook.ts";

/** Opens a notebook on the test kernel. */
const open = async (cells: readonly string[]): Promise<vscode.NotebookEditor> => {
  const editor = await openNotebook(cells);
  await selectKernel(editor, testController);
  return editor;
};

/** The label text of a completion item. */
const label = (item: vscode.CompletionItem): string =>
  typeof item.label === "string" ? item.label : item.label.label;

/** Hover contents as text. */
const hoverText = (hovers: readonly vscode.Hover[]): string =>
  hovers
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === "string" ? c : "value" in c ? c.value : ""))
    .join("\n");

suite("editing", () => {
  teardown(closeNotebooks);
  suiteTeardown(removeNotebooks);

  test("an unexecuted cell completes definitions of executed ones", async () => {
    const editor = await open(["def completionTarget (n : Nat) : Nat := n", "#eval completionTar"]);
    await runCells(editor, 0);
    const list = await vscode.commands.executeCommand<vscode.CompletionList>(
      "vscode.executeCompletionItemProvider",
      editor.notebook.cellAt(1).document.uri,
      new vscode.Position(0, 19),
    );
    const item = list.items.find((i) => label(i) === "completionTarget");
    assert.ok(item, `no completionTarget among ${list.items.map(label).join(", ")}`);
    assert.equal(item.detail, "Nat → Nat");
    assert.equal(item.kind, vscode.CompletionItemKind.Function);
    assert.deepEqual(item.range, new vscode.Range(0, 6, 0, 19));
  });

  test("hover shows the kernel's inspection", async () => {
    const editor = await open(["#check Nat.succ"]);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      "vscode.executeHoverProvider",
      editor.notebook.cellAt(0).document.uri,
      new vscode.Position(0, 12),
    );
    assert.match(hoverText(hovers), /Nat\.succ \(n : Nat\) : Nat/);
  });

  test("the goal view follows the cursor in a tactic proof", async () => {
    const api = vscode.extensions.getExtension<Api>(extensionId)!.exports;
    await vscode.commands.executeCommand("leanpyter.goals.focus");
    const editor = await open(["example (a b : Nat) : a + b = b + a := by\n  rw [Nat.add_comm]"]);
    await vscode.window.showNotebookDocument(editor.notebook);
    await vscode.commands.executeCommand("notebook.cell.edit");
    const cellEditor = vscode.window.activeTextEditor!;
    assert.equal(cellEditor.document, editor.notebook.cellAt(0).document);

    cellEditor.selection = new vscode.Selection(1, 2, 1, 2);
    await waitFor(() => api.goalView.state().kind === "goals");
    assert.deepEqual(api.goalView.state(), {
      kind: "goals",
      goals: [
        {
          name: null,
          hypotheses: [{ names: ["a", "b"], type: "Nat", value: null }],
          prefix: "⊢ ",
          target: "a + b = b + a",
        },
      ],
    });

    cellEditor.selection = new vscode.Selection(1, 19, 1, 19);
    await waitFor(() => {
      const state = api.goalView.state();
      return state.kind === "goals" && state.goals.length === 0;
    });

    cellEditor.selection = new vscode.Selection(0, 3, 0, 3);
    await waitFor(() => api.goalView.state().kind === "message");
  });
});
