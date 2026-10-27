"""Importing modules of the Lake project around a notebook."""

import os
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest
from jupyter_client.blocking.client import BlockingKernelClient
from jupyter_client.manager import KernelManager

from conftest import KERNEL_NAME, REPO_ROOT

TIMEOUT_S: float = 120.0
MATHLIB_TIMEOUT_S: float = 600.0
TOOLCHAIN: str = (REPO_ROOT / "lean-toolchain").read_text()
LAKEFILE: str = """name = "foo"
defaultTargets = ["Foo"]

[[lean_lib]]
name = "Foo"
"""


def make_project(root: Path, toolchain: str) -> Path:
    """Writes a tiny Lake project with a module ``Foo`` and a deprecated ``Foo.Old``."""
    root.mkdir(parents=True)
    (root / "lakefile.toml").write_text(LAKEFILE)
    (root / "lean-toolchain").write_text(toolchain)
    (root / "Foo.lean").write_text("import Foo.Old\ndef Foo.x : Nat := 7\n")
    (root / "Foo").mkdir()
    (root / "Foo" / "Old.lean").write_text('deprecated_module "use Foo" (since := "2026-01-01")\n')
    (root / "notebooks").mkdir()
    return root


@pytest.fixture(scope="module")
def project(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A built Lake project pinned to the kernel's toolchain."""
    root = make_project(tmp_path_factory.mktemp("lake") / "foo", TOOLCHAIN)
    subprocess.run(("lake", "build"), cwd=root, check=True, capture_output=True)
    return root


def start(cwd: Path, env: dict[str, str] | None = None) -> Iterator[BlockingKernelClient]:
    """Starts a kernel in ``cwd`` and yields a ready client."""
    km = KernelManager(kernel_name=KERNEL_NAME)
    km.start_kernel(cwd=str(cwd), env=env if env is not None else dict(os.environ))
    kc = km.client()
    kc.start_channels()
    kc.wait_for_ready(timeout=TIMEOUT_S)
    try:
        yield kc
    finally:
        kc.stop_channels()
        km.shutdown_kernel(now=True)


def run(kc: BlockingKernelClient, code: str, timeout: float = TIMEOUT_S) -> tuple[dict, str, str]:
    """Executes code; returns the reply content, stdout, and stderr."""
    streams = {"stdout": "", "stderr": ""}

    def hook(msg: dict) -> None:
        if msg["msg_type"] == "stream":
            streams[msg["content"]["name"]] += msg["content"]["text"]

    reply = kc.execute_interactive(code, timeout=timeout, output_hook=hook)
    return reply["content"], streams["stdout"], streams["stderr"]


def test_imports_project_module_from_subdirectory(project: Path) -> None:
    for kc in start(project / "notebooks"):
        reply, out, _ = run(kc, "import Foo\n#eval Foo.x")
        assert reply["status"] == "ok", reply
        assert out == "7\n"


def test_project_from_environment(project: Path, tmp_path: Path) -> None:
    env = dict(os.environ, LEANPYTER_PROJECT=str(project))
    for kc in start(tmp_path, env):
        reply, out, _ = run(kc, "import Foo\n#eval Foo.x")
        assert reply["status"] == "ok", reply
        assert out == "7\n"


def test_deprecated_import_warns(project: Path) -> None:
    for kc in start(project):
        reply, _, err = run(kc, "import Foo.Old")
        assert reply["status"] == "ok", reply
        assert "deprecated" in err


def test_local_path_dependency(tmp_path: Path) -> None:
    make_project(tmp_path / "dep", TOOLCHAIN)
    root = tmp_path / "main"
    root.mkdir()
    (root / "lakefile.toml").write_text(
        'name = "main"\n\n[[require]]\nname = "foo"\npath = "../dep"\n'
    )
    (root / "lean-toolchain").write_text(TOOLCHAIN)
    subprocess.run(("lake", "build", "Foo"), cwd=root, check=True, capture_output=True)
    for kc in start(root):
        reply, out, err = run(kc, "import Foo\n#eval Foo.x")
        assert reply["status"] == "ok", (reply, err)
        assert out == "7\n"


def test_mismatched_toolchain_is_reported(tmp_path: Path) -> None:
    root = make_project(tmp_path / "old", "leanprover/lean4:v4.0.0\n")
    for kc in start(root):
        reply, _, err = run(kc, "#eval 1")
        assert reply["status"] == "ok"
        assert "ignoring the Lake project" in err
        assert "Lean 4.0.0" in err
        _, _, err = run(kc, "#eval 2")
        assert err == ""


def test_unfetched_dependencies_are_not_cloned(tmp_path: Path) -> None:
    root = make_project(tmp_path / "unfetched", TOOLCHAIN)
    (root / "lake-manifest.json").write_text(
        '{"version": "1.1.0", "name": "foo", "lakeDir": ".lake",'
        ' "packagesDir": ".lake/packages",'
        ' "packages": [{"type": "git", "name": "dep", "url": "https://invalid.example/dep",'
        ' "rev": "0000000000000000000000000000000000000000", "inherited": false,'
        ' "scope": "", "manifestFile": "lake-manifest.json"}]}\n'
    )
    for kc in start(root):
        _, _, err = run(kc, "#eval 1")
        assert "dependencies are not fetched (dep)" in err
    assert not (root / ".lake" / "packages").exists()


def test_invalid_project_variable_is_reported(tmp_path: Path) -> None:
    env = dict(os.environ, LEANPYTER_PROJECT=str(tmp_path / "missing"))
    for kc in start(tmp_path, env):
        _, _, err = run(kc, "#eval 1")
        assert "LEANPYTER_PROJECT does not name a directory with a lakefile" in err


@pytest.mark.skipif(
    "LEANPYTER_MATHLIB_PROJECT" not in os.environ,
    reason="set LEANPYTER_MATHLIB_PROJECT to a built Mathlib project",
)
def test_mathlib() -> None:
    root = Path(os.environ["LEANPYTER_MATHLIB_PROJECT"])
    for kc in start(root):
        reply, _, err = run(
            kc,
            "import Mathlib.Tactic\nexample : (2 : ℝ) + 2 = 4 := by norm_num",
            timeout=MATHLIB_TIMEOUT_S,
        )
        assert reply["status"] == "ok", (reply, err)
