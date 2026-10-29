"""Executing Lean cells through a real kernel."""

from collections.abc import Iterator

import pytest
from jupyter_client.blocking.client import BlockingKernelClient
from jupyter_client.manager import KernelManager

from conftest import KERNEL_NAME

TIMEOUT_S: float = 60.0


@pytest.fixture(scope="module")
def kc() -> Iterator[BlockingKernelClient]:
    """A client of one kernel shared by the tests of this module."""
    km = KernelManager(kernel_name=KERNEL_NAME)
    km.start_kernel()
    client = km.client()
    client.start_channels()
    client.wait_for_ready(timeout=TIMEOUT_S)
    try:
        yield client
    finally:
        client.stop_channels()
        km.shutdown_kernel(now=True)


def run(
    kc: BlockingKernelClient, code: str, **kwargs: object
) -> tuple[dict, tuple[dict, ...]]:
    """Executes code; returns the reply content and IOPub output messages."""
    outputs: list[dict] = []

    def hook(msg: dict) -> None:
        if msg["msg_type"] in ("stream", "error", "execute_result", "display_data"):
            outputs.append(msg)

    reply = kc.execute_interactive(
        code, timeout=TIMEOUT_S, output_hook=hook, **kwargs
    )
    return reply["content"], tuple(outputs)


def stdout(outputs: tuple[dict, ...]) -> str:
    """Concatenated stdout text."""
    return "".join(
        m["content"]["text"]
        for m in outputs
        if m["msg_type"] == "stream" and m["content"]["name"] == "stdout"
    )


def test_definitions_persist(kc: BlockingKernelClient) -> None:
    reply, _ = run(kc, "def answer := 41")
    assert reply["status"] == "ok"
    reply, outputs = run(kc, "#eval answer + 1\n#check answer")
    assert reply["status"] == "ok"
    assert stdout(outputs) == "42\nanswer : Nat\n"


def test_error_reply(kc: BlockingKernelClient) -> None:
    reply, outputs = run(kc, "def bad : Nat := \"no\"\n#eval 7")
    assert reply["status"] == "error"
    assert reply["ename"] == "LeanError"
    assert reply["evalue"].startswith("1:18: error: Type mismatch")
    assert stdout(outputs) == "7\n"
    errors = tuple(m for m in outputs if m["msg_type"] == "error")
    assert len(errors) == 1
    assert errors[0]["content"]["traceback"] == reply["traceback"]


def test_silent_execution(kc: BlockingKernelClient) -> None:
    before, _ = run(kc, "")
    reply, outputs = run(kc, "#eval 1", silent=True)
    after, _ = run(kc, "")
    assert reply["status"] == "ok"
    assert outputs == ()
    assert after["execution_count"] == before["execution_count"] + 1


def test_env_magic_restores(kc: BlockingKernelClient) -> None:
    saved, _ = run(kc, "def v := 1")
    run(kc, "def w := 2")
    reply, outputs = run(kc, f"%env {saved['execution_count']}\n#check v")
    assert reply["status"] == "ok"
    assert "v : Nat" in stdout(outputs)
    reply, _ = run(kc, "#check w")
    assert reply["status"] == "error"


def test_unknown_magic(kc: BlockingKernelClient) -> None:
    reply, _ = run(kc, "%nope")
    assert reply["status"] == "error"
    assert "unknown magic" in reply["evalue"]


def test_import_cell_resets(kc: BlockingKernelClient) -> None:
    run(kc, "def before := 1")
    reply, outputs = run(kc, "import Lean\nopen Lean in\n#check (Expr.const `x [] : Expr)")
    assert reply["status"] == "ok", reply
    assert "Expr" in stdout(outputs)
    reply, _ = run(kc, "#check before")
    assert reply["status"] == "error"


def test_silent_runs_are_not_snapshots(kc: BlockingKernelClient) -> None:
    run(kc, "%reset")
    stored, _ = run(kc, "def snap := 1")
    run(kc, "def hidden := 2", silent=True)
    _, outputs = run(kc, "%env")
    listed = stdout(outputs)
    count = stored["execution_count"]
    assert listed.strip().endswith(str(count + 1)) or str(count) in listed
    assert listed.count(str(count)) >= 1
    reply, outputs = run(kc, f"%env {count}\n#check hidden")
    assert reply["status"] == "error"


def test_magic_keeps_line_numbers(kc: BlockingKernelClient) -> None:
    reply, _ = run(kc, "%reset\ndef bad : Nat := \"s\"")
    assert reply["status"] == "error"
    assert reply["evalue"].startswith("2:18:")


def test_comment_only_cell(kc: BlockingKernelClient) -> None:
    run(kc, "def present := 1")
    reply, _ = run(kc, "-- just a note")
    assert reply["status"] == "ok"


# Fails after half a second, so requests sent right after it are queued.
SLOW_FAILURE: str = "#eval IO.sleep 500\n#check undefined_name"


def replies_to(kc: BlockingKernelClient, msg_ids: tuple[str, ...]) -> dict[str, dict]:
    """Waits for the shell replies to ``msg_ids``, keyed by request id."""
    got: dict[str, dict] = {}
    while len(got) < len(msg_ids):
        reply = kc.get_shell_msg(timeout=TIMEOUT_S)
        if (parent := reply["parent_header"]["msg_id"]) in msg_ids:
            got[parent] = reply["content"]
    return got


def test_stop_on_error_aborts_queued_executions(kc: BlockingKernelClient) -> None:
    failing = kc.execute(SLOW_FAILURE)
    queued = kc.execute("def queued_after_failure := 1")
    got = replies_to(kc, (failing, queued))
    assert got[failing]["status"] == "error"
    assert got[queued] == {"status": "aborted"}
    reply, _ = run(kc, "#check queued_after_failure")
    assert reply["status"] == "error"


def test_queued_executions_run_without_stop_on_error(kc: BlockingKernelClient) -> None:
    failing = kc.execute(SLOW_FAILURE, stop_on_error=False)
    queued = kc.execute("def ran_after_failure := 1")
    got = replies_to(kc, (failing, queued))
    assert got[failing]["status"] == "error"
    assert got[queued]["status"] == "ok"


def test_user_expressions(kc: BlockingKernelClient) -> None:
    reply, _ = run(
        kc,
        "def userExprBase := 20",
        user_expressions={"sum": "userExprBase + 1", "bad": "undefinedName"},
    )
    assert reply["status"] == "ok"
    results = reply["user_expressions"]
    assert results["sum"] == {"status": "ok", "data": {"text/plain": "21"}, "metadata": {}}
    assert results["bad"]["status"] == "error"
    assert results["bad"]["ename"] == "LeanError"
    assert results["bad"]["evalue"].startswith("1:1: ")
    assert "undefinedName" in results["bad"]["evalue"]


def test_user_expressions_that_are_not_strings(kc: BlockingKernelClient) -> None:
    # jupyter_client refuses non-string values, so the request is built by hand.
    content = {"code": "#eval 0", "silent": False, "user_expressions": {"n": 1, "ok": "2"}}
    msg = kc.session.msg("execute_request", content)
    kc.shell_channel.send(msg)
    msg_id = msg["header"]["msg_id"]
    results = replies_to(kc, (msg_id,))[msg_id]["user_expressions"]
    assert results["n"]["status"] == "error"
    assert results["ok"]["data"] == {"text/plain": "2"}


def test_user_expressions_after_a_magic(kc: BlockingKernelClient) -> None:
    run(kc, "def afterMagic := 5")
    reply, _ = run(kc, "%env", user_expressions={"v": "afterMagic"})
    assert reply["user_expressions"]["v"]["data"] == {"text/plain": "5"}


def test_user_expressions_skipped_after_failure(kc: BlockingKernelClient) -> None:
    reply, _ = run(kc, "#check undefinedName", user_expressions={"one": "1"}, stop_on_error=False)
    assert reply["status"] == "error"
    assert "user_expressions" not in reply


def diagnostics(kc: BlockingKernelClient, code: str) -> list[dict]:
    """Executes code; returns the diagnostics in the reply's metadata."""
    reply = kc.execute_interactive(code, timeout=TIMEOUT_S, output_hook=lambda _: None)
    return reply["metadata"]["leanpyter"]["diagnostics"]


def test_diagnostics_in_reply_metadata(kc: BlockingKernelClient) -> None:
    error, info = diagnostics(kc, 'def diagBad : Nat := "no"\n#eval 7')
    assert error["severity"] == "error"
    assert (error["start"], error["end"]) == ({"line": 0, "column": 21}, {"line": 0, "column": 25})
    assert error["message"].startswith("Type mismatch")
    assert info == {
        "severity": "information",
        "start": {"line": 1, "column": 0},
        "end": {"line": 1, "column": 5},
        "message": "7",
    }


def test_diagnostics_include_warnings(kc: BlockingKernelClient) -> None:
    (warning,) = diagnostics(kc, "def unusedArg (x : Nat) : Nat := 1")
    assert warning["severity"] == "warning"
    assert warning["start"] == {"line": 0, "column": 15}


def test_diagnostic_columns_count_code_points(kc: BlockingKernelClient) -> None:
    (error,) = diagnostics(kc, "#check 𝔽x")
    assert (error["start"], error["end"]) == ({"line": 0, "column": 7}, {"line": 0, "column": 9})


def test_diagnostics_keep_line_numbers_after_a_magic(kc: BlockingKernelClient) -> None:
    (error,) = diagnostics(kc, '%env\ndef diagMagic : Nat := "s"')
    assert error["start"] == {"line": 1, "column": 23}


GOALS_MIME: str = "application/vnd.leanpyter.goals+json"


def test_inspect_reply_has_goals_as_json(kc: BlockingKernelClient) -> None:
    code = "example (n : Nat) : n + 0 = n := by\n  simp"
    msg_id = kc.inspect(code, cursor_pos=code.index("simp"))
    data = replies_to(kc, (msg_id,))[msg_id]["data"]
    assert "⊢ n + 0 = n" in data["text/plain"]
    assert data[GOALS_MIME] == {
        "goals": [
            {
                "name": None,
                "hypotheses": [{"names": ["n"], "type": "Nat", "value": None}],
                "prefix": "⊢ ",
                "target": "n + 0 = n",
            }
        ]
    }


def test_inspect_reply_outside_tactics_has_no_goals(kc: BlockingKernelClient) -> None:
    msg_id = kc.inspect("#check Nat.succ", cursor_pos=len("#check Nat.su"))
    data = replies_to(kc, (msg_id,))[msg_id]["data"]
    assert "Nat.succ" in data["text/markdown"]
    assert GOALS_MIME not in data


def test_complete_reply_describes_matches(kc: BlockingKernelClient) -> None:
    run(kc, "def completionTarget (n : Nat) : Nat := n")
    code = "#eval completionTar"
    msg_id = kc.complete(code, cursor_pos=len(code))
    reply = replies_to(kc, (msg_id,))[msg_id]
    assert reply["matches"] == ["completionTarget"]
    # 3 is the LSP CompletionItemKind of functions.
    assert reply["metadata"]["leanpyter"]["items"] == [
        {"label": "completionTarget", "kind": 3, "detail": "Nat → Nat"}
    ]
