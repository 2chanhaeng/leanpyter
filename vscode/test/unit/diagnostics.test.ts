import * as assert from "node:assert/strict";
import { suite, test } from "node:test";
import { replyDiagnostics, utf16Column } from "../../src/jupyter/diagnostics.ts";

suite("diagnostics", () => {
  test("well-formed diagnostics are read from the reply metadata", () => {
    const error = {
      severity: "error",
      start: { line: 0, column: 7 },
      end: { line: 0, column: 9 },
      message: "Unknown identifier",
    };
    const metadata = {
      leanpyter: {
        diagnostics: [error, { severity: "fatal" }, { ...error, start: { line: -1, column: 0 } }],
      },
    };
    assert.deepEqual(replyDiagnostics(metadata), [error]);
    assert.deepEqual(replyDiagnostics({}), []);
  });

  test("code point columns become UTF-16 columns", () => {
    assert.equal(utf16Column("#check 𝔽x", 7), 7);
    assert.equal(utf16Column("#check 𝔽x", 9), 10);
    assert.equal(utf16Column("λ x", 3), 3);
    assert.equal(utf16Column("ab", 5), 2);
  });
});
