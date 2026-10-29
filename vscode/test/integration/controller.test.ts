import * as assert from "node:assert/strict";
import { closeNotebooks, openNotebook, removeNotebooks } from "./notebook.ts";

suite("controller", () => {
  teardown(closeNotebooks);
  suiteTeardown(removeNotebooks);

  test("cells of a Lean notebook are Lean 4", async () => {
    const editor = await openNotebook(["#eval 1"]);
    assert.equal(editor.notebook.cellAt(0).document.languageId, "lean4");
  });
});
