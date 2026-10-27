"""Checks the Lean wire protocol against jupyter_client's Session."""

import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest
import zmq
from jupyter_client.session import Session

KEY: bytes = b"a-secret-key"
TIMEOUT_MS: int = 5000


@pytest.fixture
def server(bin_dir: Path) -> Iterator[tuple[subprocess.Popen[str], str]]:
    """Starts the Lean signed echo server; yields it and its endpoint."""
    proc = subprocess.Popen(
        (str(bin_dir / "wire-echo"), KEY.decode()),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    endpoint = proc.stdout.readline().strip()
    try:
        yield proc, endpoint
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.fixture
def dealer(server: tuple[subprocess.Popen[str], str]) -> Iterator[zmq.Socket]:
    """A DEALER socket connected to the echo server."""
    with zmq.Context() as ctx, ctx.socket(zmq.DEALER) as sock:
        sock.setsockopt(zmq.LINGER, 0)
        sock.connect(server[1])
        yield sock


def receive(session: Session, sock: zmq.Socket) -> dict | None:
    """Receives one message, or returns None on timeout."""
    if not sock.poll(TIMEOUT_MS):
        return None
    _, msg = session.recv(sock)
    return msg


def test_reply_is_signed_and_parented(dealer: zmq.Socket) -> None:
    session = Session(key=KEY, username="tester")
    content = {"code": "#eval 'λ'", "nested": {"values": [1, 2.5, None, True]}}
    sent = session.send(dealer, "echo_request", content)
    reply = receive(session, dealer)
    assert reply is not None
    assert reply["header"]["msg_type"] == "echo_reply"
    assert reply["parent_header"]["msg_id"] == sent["header"]["msg_id"]
    assert reply["content"] == {"echo": content}
    assert reply["header"]["session"] != session.session
    assert reply["header"]["version"] == "5.3"
    assert reply["header"]["date"] is not None


def test_wrong_key_is_dropped(
    dealer: zmq.Socket, server: tuple[subprocess.Popen[str], str]
) -> None:
    bad = Session(key=b"wrong-key")
    bad.send(dealer, "echo_request", {})
    assert not dealer.poll(500)
    good = Session(key=KEY)
    good.send(dealer, "shutdown_request", {"restart": False})
    assert receive(good, dealer) is not None
    _, stderr = server[0].communicate(timeout=5)
    assert "invalid signature" in stderr


def test_many_messages_in_order(dealer: zmq.Socket) -> None:
    session = Session(key=KEY)
    sent = tuple(
        session.send(dealer, "echo_request", {"i": i})["header"]["msg_id"]
        for i in range(50)
    )
    replies = tuple(receive(session, dealer) for _ in sent)
    assert tuple(r["parent_header"]["msg_id"] for r in replies if r) == sent


def test_parent_header_is_copied_verbatim(dealer: zmq.Socket) -> None:
    session = Session(key=KEY)
    msg = session.msg("echo_request", {})
    msg["header"]["subshell_id"] = "sub-1"
    session.send(dealer, msg)
    reply = receive(session, dealer)
    assert reply is not None
    assert reply["parent_header"]["subshell_id"] == "sub-1"
    assert reply["parent_header"]["msg_id"] == msg["header"]["msg_id"]
