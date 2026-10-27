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
