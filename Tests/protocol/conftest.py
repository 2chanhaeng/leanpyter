"""Shared fixtures for the protocol tests."""

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

REPO_ROOT: Path = Path(__file__).resolve().parents[2]
BIN_DIR: Path = REPO_ROOT / ".lake" / "build" / "bin"
KERNEL: Path = BIN_DIR / "leanpyter"
KERNEL_NAME: str = "leanpyter"
DATA_DIR: pytest.StashKey[Path] = pytest.StashKey[Path]()


def pytest_configure(config: pytest.Config) -> None:
    """Points Jupyter at a kernelspec for the freshly built kernel.

    ``JUPYTER_PATH`` takes precedence over user and system kernelspecs, so
    the tests never pick up a previously installed leanpyter.
    """
    if not KERNEL.is_file():
        raise pytest.UsageError(f"{KERNEL} is missing; run `mise run build`")
    data_dir = Path(tempfile.mkdtemp(prefix="leanpyter-jupyter-"))
    config.stash[DATA_DIR] = data_dir
    subprocess.run(
        (str(KERNEL), "--write-kernelspec", str(data_dir / "kernels" / KERNEL_NAME)),
        check=True,
    )
    os.environ["JUPYTER_PATH"] = str(data_dir)


def pytest_unconfigure(config: pytest.Config) -> None:
    """Removes the temporary kernelspec directory."""
    data_dir = config.stash.get(DATA_DIR, None)
    if data_dir is not None:
        shutil.rmtree(data_dir, ignore_errors=True)


@pytest.fixture(scope="session")
def bin_dir() -> Path:
    """Directory holding the executables built by ``lake build``."""
    return BIN_DIR
