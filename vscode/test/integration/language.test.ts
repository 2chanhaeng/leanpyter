import * as assert from "node:assert/strict";
import * as vscode from "vscode";

suite("language", () => {
  test("Lean 4 is registered without the Lean 4 extension", async () => {
    assert.equal(vscode.extensions.getExtension("leanprover.lean4"), undefined);
    assert.ok((await vscode.languages.getLanguages()).includes("lean4"));
  });
});
