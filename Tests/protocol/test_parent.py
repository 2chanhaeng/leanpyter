"""The kernel exits when the process that launched it dies."""

import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from conftest import KERNEL

TIMEOUT_S: float = 10.0

LAUNCHER: str = """
import os, subprocess, sys, time
from jupyter_client.connect import write_connection_file
path, _ = write_connection_file(sys.argv[1])
parent = str(os.getpid()) if sys.argv[3] == "self" else sys.argv[3]
env = dict(os.environ, JPY_PARENT_PID=parent)
proc = subprocess.Popen((sys.argv[2], "-f", path), env=env)
print(proc.pid, flush=True)
if len(sys.argv) > 4:
    time.sleep(float(sys.argv[4]))
    os._exit(0)
proc.wait()
"""


def alive(pid: int) -> bool:
    """Whether a process with this pid exists."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def launch(
    tmp_path: Path, parent_pid: str, exit_after_s: float | None = None, capture_stderr: bool = False
) -> subprocess.Popen[str]:
    """Starts a launcher process that runs the kernel as its child.

    ``parent_pid = "self"`` passes the launcher's own pid as
    ``JPY_PARENT_PID``.  With ``exit_after_s``, the launcher exits that long
    after starting the kernel instead of waiting for it.  With
    ``capture_stderr``, the kernel's stderr is readable from the launcher's.
    """
    extra = () if exit_after_s is None else (str(exit_after_s),)
    return subprocess.Popen(
        (sys.executable, "-c", LAUNCHER, str(tmp_path / "conn.json"), str(KERNEL), parent_pid, *extra),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE if capture_stderr else None,
        text=True,
    )


def wait_gone(pid: int) -> bool:
    """Waits up to ``TIMEOUT_S`` for a process to exit."""
    deadline = time.monotonic() + TIMEOUT_S
    while alive(pid) and time.monotonic() < deadline:
        time.sleep(0.1)
    return not alive(pid)


@pytest.mark.parametrize("parent_pid", ("0", "2147483648", "4294967295"))
def test_wrong_jpy_parent_pid_is_ignored(tmp_path: Path, parent_pid: str) -> None:
    launcher = launch(tmp_path, parent_pid)
    assert launcher.stdout is not None
    kernel_pid = int(launcher.stdout.readline())
    try:
        time.sleep(2.0)
        assert alive(kernel_pid)
    finally:
        os.kill(kernel_pid, signal.SIGKILL)
        launcher.wait(timeout=TIMEOUT_S)


def test_kernel_exits_with_parent(tmp_path: Path) -> None:
    launcher = launch(tmp_path, "")
    assert launcher.stdout is not None
    kernel_pid = int(launcher.stdout.readline())
    try:
        time.sleep(0.5)
        assert alive(kernel_pid)
        launcher.send_signal(signal.SIGKILL)
        launcher.wait(timeout=TIMEOUT_S)
        assert wait_gone(kernel_pid)
    finally:
        if alive(kernel_pid):
            os.kill(kernel_pid, signal.SIGKILL)


@pytest.mark.parametrize("exit_after_s", (0.0, 0.05, 0.15, 0.3))
def test_kernel_exits_when_parent_dies_during_startup(tmp_path: Path, exit_after_s: float) -> None:
    launcher = launch(tmp_path, "self", exit_after_s, capture_stderr=True)
    assert launcher.stdout is not None and launcher.stderr is not None
    kernel_pid = int(launcher.stdout.readline())
    launcher.wait(timeout=TIMEOUT_S)
    try:
        assert wait_gone(kernel_pid)
        assert "parent process exited" in launcher.stderr.read()
    finally:
        if alive(kernel_pid):
            os.kill(kernel_pid, signal.SIGKILL)


def test_kernel_exits_when_jupyter_is_gone_at_startup(tmp_path: Path) -> None:
    gone = subprocess.Popen(("true",))
    gone.wait()
    launcher = launch(tmp_path, str(gone.pid), capture_stderr=True)
    assert launcher.stdout is not None and launcher.stderr is not None
    kernel_pid = int(launcher.stdout.readline())
    try:
        assert wait_gone(kernel_pid)
        assert "parent process exited before startup" in launcher.stderr.read()
    finally:
        if alive(kernel_pid):
            os.kill(kernel_pid, signal.SIGKILL)
        launcher.wait(timeout=TIMEOUT_S)
