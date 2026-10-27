"""Checks the Lean ZeroMQ bindings against pyzmq."""

import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest
import zmq

TIMEOUT_MS: int = 5000
FRAMES: tuple[bytes, ...] = (b"hello", b"", bytes(range(256)), b"x" * 1_000_000)


@pytest.fixture
def echo_endpoint(bin_dir: Path) -> Iterator[str]:
    """Starts the Lean echo server and yields its bound endpoint."""
    proc = subprocess.Popen(
        (str(bin_dir / "zmq-echo"),),
        stdout=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    endpoint = proc.stdout.readline().strip()
    try:
        yield endpoint
    finally:
        proc.kill()
        proc.wait(timeout=5)


def request(endpoint: str, frames: tuple[bytes, ...]) -> tuple[bytes, ...]:
    """Sends one multipart request and returns the reply frames."""
    with zmq.Context() as ctx, ctx.socket(zmq.REQ) as sock:
        sock.setsockopt(zmq.LINGER, 0)
        sock.setsockopt(zmq.RCVTIMEO, TIMEOUT_MS)
        sock.connect(endpoint)
        sock.send_multipart(frames)
        return tuple(sock.recv_multipart())


def test_endpoint_is_tcp(echo_endpoint: str) -> None:
    assert echo_endpoint.startswith("tcp://127.0.0.1:")


def test_multipart_round_trip(echo_endpoint: str) -> None:
    assert request(echo_endpoint, FRAMES) == FRAMES


def test_repeated_requests(echo_endpoint: str) -> None:
    for i in range(20):
        frames = (str(i).encode(), b"payload")
        assert request(echo_endpoint, frames) == frames


def test_quit_stops_server(bin_dir: Path) -> None:
    proc = subprocess.Popen(
        (str(bin_dir / "zmq-echo"),),
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc.stdout is not None
        endpoint = proc.stdout.readline().strip()
        assert request(endpoint, (b"quit",)) == (b"quit",)
        assert proc.wait(timeout=5) == 0
    finally:
        proc.kill()
        proc.wait(timeout=5)
