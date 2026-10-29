import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import {
  closeNotebooks,
  errorOf,
  mimes,
  openNotebook,
  outputText,
  removeNotebooks,
  runCells,
  selectKernel,
  testController,
  waitFor,
} from "./notebook.ts";

/** Kernel-checked `decide` over a long list: takes about 20 s if not interrupted. */
const slowProof =
  "theorem slow : (List.range 200000).foldl (· + ·) 0 = 19999900000 := by decide +kernel";

/** Opens a notebook on the test kernel. */
const open = async (cells: readonly string[]): Promise<vscode.NotebookEditor> => {
  const editor = await openNotebook(cells);
  await selectKernel(editor, testController);
  return editor;
};

suite("execution", () => {
  teardown(closeNotebooks);
  suiteTeardown(removeNotebooks);

  test("definitions carry over to later cells", async () => {
    const editor = await open(["def answer := 41", "#eval answer + 1\n#check answer"]);
    await runCells(editor, 0, 2);
    const [first, second] = editor.notebook.getCells();
    assert.equal(first!.executionSummary?.success, true);
    assert.equal(first!.executionSummary?.executionOrder, 1);
    assert.equal(second!.executionSummary?.executionOrder, 2);
    assert.equal(outputText(second!, mimes.stdout), "42\nanswer : Nat\n");
  });

  test("an error fails the cell and aborts the queued ones", async () => {
    const editor = await open(['def bad : Nat := "no"\n#eval 7', "#eval 1"]);
    await runCells(editor, 0, 2);
    const [failed, aborted] = editor.notebook.getCells();
    assert.equal(failed!.executionSummary?.success, false);
    assert.equal(outputText(failed!, mimes.stdout), "7\n");
    assert.equal(errorOf(failed!)?.name, "LeanError");
    assert.match(errorOf(failed!)?.message ?? "", /^1:18: error: Type mismatch/);
    assert.equal(aborted!.executionSummary?.success, undefined);
    assert.equal(aborted!.outputs.length, 0);
  });

  test("%env continues from a stored environment", async () => {
    const editor = await open(["def v := 1", "def w := 2", "%env 1\n#check v", "#check w"]);
    await runCells(editor, 0, 4);
    const cells = editor.notebook.getCells();
    assert.equal(
      outputText(cells[2]!, mimes.stdout),
      "continuing from the environment of execution 1\nv : Nat\n",
    );
    assert.equal(cells[3]!.executionSummary?.success, false);
    assert.match(errorOf(cells[3]!)?.message ?? "", /Unknown identifier `w`/);
  });

  test("interrupting stops the running cell and aborts the queued ones", async () => {
    const editor = await open(["#eval 0", slowProof, "#eval 1"]);
    await runCells(editor, 0);
    const running = runCells(editor, 1, 3);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const started = Date.now();
    await vscode.commands.executeCommand("notebook.cancelExecution");
    await running;
    assert.ok(Date.now() - started < 10_000);
    const [, interrupted, aborted] = editor.notebook.getCells();
    assert.equal(interrupted!.executionSummary?.success, false);
    assert.equal(errorOf(interrupted!)?.name, "Interrupted");
    assert.equal(aborted!.executionSummary?.success, undefined);
  });

  test("restarting the kernel drops the environment", async () => {
    const editor = await open(["def kept := 1", "#check kept"]);
    await runCells(editor, 0);
    await vscode.commands.executeCommand("leanpyter.restartKernel");
    await runCells(editor, 1);
    const cell = editor.notebook.cellAt(1);
    assert.equal(cell.executionSummary?.success, false);
    assert.equal(cell.executionSummary?.executionOrder, 1);
  });

  test("the kernelspec and language are saved in the notebook", async () => {
    const editor = await open(["#eval 1"]);
    await runCells(editor, 0);
    const metadata = () => editor.notebook.metadata["metadata"] ?? {};
    await waitFor(() => metadata().kernelspec !== undefined);
    assert.deepEqual(metadata().kernelspec, {
      name: "leanpyter",
      display_name: "Lean 4",
      language: "lean4",
    });
    assert.equal(metadata().language_info?.name, "lean4");
  });
});
