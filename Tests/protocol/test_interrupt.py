"""Interrupting running cells."""

import time
from collections.abc import Iterator

import pytest
from jupyter_client.blocking.client import BlockingKernelClient
from jupyter_client.manager import KernelManager

from conftest import KERNEL_NAME

TIMEOUT_S: float = 60.0
INTERRUPT_AFTER_S: float = 1.0
# Kernel-checked `decide` over a long list: takes ~20 s if not interrupted.
SLOW_PROOF: str = (
    "theorem slow : (List.range 200000).foldl (· + ·) 0 = 19999900000 := "
    "by decide +kernel"
)


@pytest.fixture
def kernel() -> Iterator[tuple[KernelManager, BlockingKernelClient]]:
    """A started kernel with a ready client."""
    km = KernelManager(kernel_name=KERNEL_NAME)
    km.start_kernel()
    kc = km.client()
    kc.start_channels()
    kc.wait_for_ready(timeout=TIMEOUT_S)
    try:
        yield km, kc
    finally:
        kc.stop_channels()
        if km.is_alive():
            km.shutdown_kernel(now=True)


def reply_to(kc: BlockingKernelClient, msg_id: str, timeout: float) -> dict:
    """Waits for the shell reply to ``msg_id``."""
    deadline = time.monotonic() + timeout
    while True:
        reply = kc.get_shell_msg(timeout=max(0.1, deadline - time.monotonic()))
        if reply["parent_header"]["msg_id"] == msg_id:
            return reply["content"]


def stderr_until(kc: BlockingKernelClient, needle: str, timeout: float) -> str:
    """Collects stderr text until it contains ``needle``."""
    deadline = time.monotonic() + timeout
    text = ""
    while needle not in text:
        msg = kc.get_iopub_msg(timeout=max(0.1, deadline - time.monotonic()))
        if msg["msg_type"] == "stream" and msg["content"]["name"] == "stderr":
            text += msg["content"]["text"]
    return text


def test_interrupt_stops_kernel_check(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    km, kc = kernel
    kc.execute_interactive("def keep := 1", timeout=TIMEOUT_S)
    started = time.monotonic()
    msg_id = kc.execute(SLOW_PROOF)
    time.sleep(INTERRUPT_AFTER_S)
    km.interrupt_kernel()
    reply = reply_to(kc, msg_id, TIMEOUT_S)
    assert reply["status"] == "error"
    assert reply["ename"] == "Interrupted"
    assert reply["traceback"] == ["execution was interrupted"]
    assert time.monotonic() - started < 10
    after = kc.execute_interactive("#check slow", timeout=TIMEOUT_S)["content"]
    assert after["status"] == "error"
    after = kc.execute_interactive("#eval keep", timeout=TIMEOUT_S)["content"]
    assert after["status"] == "ok"


def test_uninterruptible_eval_warns_and_shuts_down(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    km, kc = kernel
    kc.execute_interactive(
        "partial def spin (n : Nat) : Nat := spin (n + 1)", timeout=TIMEOUT_S
    )
    kc.execute("#eval spin 0")
    time.sleep(INTERRUPT_AFTER_S)
    km.interrupt_kernel()
    assert "does not respond to the interrupt" in stderr_until(
        kc, "restart the kernel", TIMEOUT_S
    )
    started = time.monotonic()
    km.request_shutdown()
    while km.is_alive() and time.monotonic() - started < TIMEOUT_S:
        time.sleep(0.1)
    assert not km.is_alive()
    assert time.monotonic() - started < 5
    assert km.provisioner is not None
    assert km.provisioner.process is not None
    assert km.provisioner.process.returncode == 0


def test_speculation_ignoring_cancellation_is_abandoned(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    _, kc = kernel
    reply = kc.execute_interactive(
        "import Lean\nopen Lean Elab Term in\n"
        'elab "spin!" : term => do\n  repeat\n    pure ()\n  return mkConst ``Nat.zero',
        timeout=TIMEOUT_S,
    )
    assert reply["content"]["status"] == "ok"
    started = time.monotonic()
    inspected = kc.inspect("#check spin!", 8, reply=True, timeout=TIMEOUT_S)
    assert inspected["content"]["found"] is False
    assert time.monotonic() - started < 10.0
    # The abandoned speculation still spins, so the next one is not started.
    started = time.monotonic()
    inspected = kc.inspect("#check spin!", 8, reply=True, timeout=TIMEOUT_S)
    assert inspected["content"]["found"] is False
    assert time.monotonic() - started < 1.0
    info = kc.kernel_info(reply=True, timeout=TIMEOUT_S)
    assert info["content"]["status"] == "ok"


def test_requests_after_the_failure_are_not_aborted(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    _, kc = kernel
    kc.execute_interactive(
        "import Lean\nopen Lean Elab Term in\n"
        'elab "spin!" : term => do\n  repeat\n    pure ()\n  return mkConst ``Nat.zero',
        timeout=TIMEOUT_S,
    )
    failing = kc.execute("#eval IO.sleep 500\n#check undefined_name")
    # Queued behind the failure; keeps the shell thread busy for ~3 s.
    inspecting = kc.inspect("#check spin!", 8)
    assert reply_to(kc, failing, TIMEOUT_S)["status"] == "error"
    later = kc.execute("def sent_after_failure := 1")
    assert reply_to(kc, inspecting, TIMEOUT_S)["found"] is False
    assert reply_to(kc, later, TIMEOUT_S)["status"] == "ok"


def test_interrupted_user_expression_reports_interrupted(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    km, kc = kernel
    slow_term = "(by decide +kernel : (List.range 200000).foldl (· + ·) 0 = 19999900000)"
    # Expressions are evaluated in key order.
    msg_id = kc.execute("def g := 1", user_expressions={"a_slow": slow_term, "b_next": "1"})
    time.sleep(INTERRUPT_AFTER_S)
    km.interrupt_kernel()
    results = reply_to(kc, msg_id, TIMEOUT_S)["user_expressions"]
    assert results["a_slow"]["ename"] == "Interrupted"
    assert results["b_next"]["ename"] == "Interrupted"
