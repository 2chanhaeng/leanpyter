"""Shared fixtures for the protocol tests."""

from pathlib import Path

import pytest

REPO_ROOT: Path = Path(__file__).resolve().parents[2]
BIN_DIR: Path = REPO_ROOT / ".lake" / "build" / "bin"


@pytest.fixture(scope="session")
def bin_dir() -> Path:
    """Directory holding the executables built by ``lake build``."""
    if not BIN_DIR.is_dir():
        pytest.fail(f"{BIN_DIR} is missing; run `mise run build` first")
    return BIN_DIR
