"""Startup, heartbeat, and shutdown behaviour of the kernel process."""

import json
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from jupyter_client.blocking.client import BlockingKernelClient
from jupyter_client.manager import KernelManager

from conftest import KERNEL, KERNEL_NAME

TIMEOUT_S: float = 10.0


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


def reply_to(kc: BlockingKernelClient, msg_id: str) -> dict:
    """Waits for the shell reply to ``msg_id``.

    ``wait_for_ready`` resends kernel_info_request every second, so a kernel
    slower to start leaves extra kernel_info_reply messages on the channel.
    """
    deadline = time.monotonic() + TIMEOUT_S
    while True:
        reply = kc.get_shell_msg(timeout=max(0.1, deadline - time.monotonic()))
        if reply["parent_header"]["msg_id"] == msg_id:
            return reply


def test_kernel_info(kernel: tuple[KernelManager, BlockingKernelClient]) -> None:
    _, kc = kernel
    reply = kc.kernel_info(reply=True, timeout=TIMEOUT_S)
    content = reply["content"]
    assert content["status"] == "ok"
    assert content["implementation"] == "leanpyter"
    assert content["language_info"]["name"] == "lean4"


def test_status_brackets_requests(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    _, kc = kernel
    while kc.iopub_channel.msg_ready():
        kc.get_iopub_msg(timeout=TIMEOUT_S)
    msg_id = kc.kernel_info()
    states = []
    while len(states) < 2:
        msg = kc.get_iopub_msg(timeout=TIMEOUT_S)
        if msg["parent_header"].get("msg_id") == msg_id:
            states.append(msg["content"]["execution_state"])
    assert states == ["busy", "idle"]


def test_heartbeat(kernel: tuple[KernelManager, BlockingKernelClient]) -> None:
    _, kc = kernel
    time.sleep(1.0)
    assert kc.hb_channel.is_beating()


def test_execute_counts(kernel: tuple[KernelManager, BlockingKernelClient]) -> None:
    _, kc = kernel
    first = kc.execute_interactive("", timeout=TIMEOUT_S)["content"]
    silent = kc.execute_interactive("", silent=True, timeout=TIMEOUT_S)["content"]
    second = kc.execute_interactive("", timeout=TIMEOUT_S)["content"]
    assert first["status"] == "ok"
    assert silent["execution_count"] == first["execution_count"]
    assert second["execution_count"] == first["execution_count"] + 1


def test_interrupt_message(kernel: tuple[KernelManager, BlockingKernelClient]) -> None:
    km, _ = kernel
    km.interrupt_kernel()
    assert km.is_alive()


def test_shutdown_via_control(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    km, _ = kernel
    km.request_shutdown()
    deadline = time.monotonic() + TIMEOUT_S
    while km.is_alive() and time.monotonic() < deadline:
        time.sleep(0.1)
    assert not km.is_alive()
    assert km.provisioner is not None
    assert km.provisioner.process is not None
    assert km.provisioner.process.returncode == 0


def test_shutdown_via_shell(kernel: tuple[KernelManager, BlockingKernelClient]) -> None:
    km, kc = kernel
    msg = kc.session.msg("shutdown_request", {"restart": False})
    kc.shell_channel.send(msg)
    reply = reply_to(kc, msg["header"]["msg_id"])
    assert reply["msg_type"] == "shutdown_reply"
    deadline = time.monotonic() + TIMEOUT_S
    while km.is_alive() and time.monotonic() < deadline:
        time.sleep(0.1)
    assert not km.is_alive()


def test_execute_input_is_broadcast(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    _, kc = kernel
    inputs = []

    def hook(msg: dict) -> None:
        if msg["msg_type"] == "execute_input":
            inputs.append(msg["content"])

    reply = kc.execute_interactive("", timeout=TIMEOUT_S, output_hook=hook)
    count = reply["content"]["execution_count"]
    assert inputs == [{"code": "", "execution_count": count}]


def test_reply_precedes_idle(kernel: tuple[KernelManager, BlockingKernelClient]) -> None:
    _, kc = kernel
    msg_id = kc.kernel_info()
    reply = reply_to(kc, msg_id)
    while True:
        msg = kc.get_iopub_msg(timeout=TIMEOUT_S)
        if msg["parent_header"].get("msg_id") != msg_id:
            continue
        if msg["content"].get("execution_state") == "idle":
            break
    assert msg["header"]["date"] >= reply["header"]["date"]


def test_replayed_request_is_dropped(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    km, kc = kernel
    socket = km.connect_shell()
    try:
        frames = kc.session.serialize(kc.session.msg("kernel_info_request", {}))
        socket.send_multipart(frames)
        assert socket.poll(int(TIMEOUT_S * 1000))
        socket.recv_multipart()
        socket.send_multipart(frames)
        assert not socket.poll(1000)
    finally:
        socket.close(linger=0)


def test_malformed_messages_are_survived(
    kernel: tuple[KernelManager, BlockingKernelClient],
) -> None:
    km, kc = kernel
    socket = km.connect_shell()
    try:
        for frames in ((b"",), (b"garbage",), (b"<IDS|MSG>", b"sig", b"{}")):
            socket.send_multipart(frames)
    finally:
        socket.close(linger=0)
    reply = kc.kernel_info(reply=True, timeout=TIMEOUT_S)
    assert reply["content"]["status"] == "ok"


def test_kernelspec_owns_its_executable(tmp_path: Path) -> None:
    spec = tmp_path / "spec"
    subprocess.run((str(KERNEL), "--write-kernelspec", str(spec)), check=True)
    argv = json.loads((spec / "kernel.json").read_text())["argv"]
    exe = Path(argv[0])
    assert exe.parent == spec.resolve()
    try:
        version = subprocess.run((str(exe), "--version"), check=True, capture_output=True, text=True)
        assert version.stdout.strip()
    finally:
        # The copy is as large as the kernel; pytest keeps recent tmp_path dirs.
        exe.unlink(missing_ok=True)
