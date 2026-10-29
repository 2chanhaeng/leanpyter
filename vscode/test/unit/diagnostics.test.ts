import * as assert from "node:assert/strict";
import { suite, test } from "node:test";
import { replyDiagnostics } from "../../src/jupyter/diagnostics.ts";
import { codePointOffset, utf16Offset } from "../../src/jupyter/offsets.ts";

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

  test("code point offsets and UTF-16 offsets convert into each other", () => {
    assert.equal(utf16Offset("#check 𝔽x", 7), 7);
    assert.equal(utf16Offset("#check 𝔽x", 9), 10);
    assert.equal(utf16Offset("λ x", 3), 3);
    assert.equal(utf16Offset("ab", 5), 2);
    assert.equal(codePointOffset("#check 𝔽x", 10), 9);
    assert.equal(codePointOffset("#check 𝔽x", 7), 7);
  });
});
