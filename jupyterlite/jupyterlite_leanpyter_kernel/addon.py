"""A JupyterLite addon that checks a leanpyter bundle and copies it in.

The kernel loads its bundle from ``leanpyter/`` below the site by default, so
``jupyter lite build --LeanpyterAddon.bundle_dir=<dir>`` (or the same setting
in ``jupyter_lite_config.json``) is all a site needs.  Every part listed by the
manifest and the pack index is checked against its size and SHA-256 while it
is copied; ``leanpyter-pack verify`` also checks the decoded files.
"""

import hashlib
import json
import shutil
from collections.abc import Iterator
from pathlib import Path, PurePosixPath
from typing import NotRequired, TypedDict, cast
from urllib.parse import unquote

from jupyterlite_core.addons.base import BaseAddon
from traitlets import Unicode

MANIFEST_NAME = "leanpyter-bundle.json"
SITE_DIR = "leanpyter"
FORMAT_VERSION = 1
READ_BYTES = 1 << 20


class Part(TypedDict):
    """One stored part of a file."""

    path: str
    size: int
    sha256: str


class Stored(TypedDict):
    """A file stored as parts: a bundle file or a pack."""

    parts: list[Part]


class Manifest(TypedDict):
    """The fields of ``leanpyter-bundle.json`` that the addon reads."""

    format: int
    files: dict[str, Stored]
    packIndex: NotRequired[str]


class PackIndex(TypedDict):
    """The fields of the pack index that the addon reads."""

    format: int
    packs: dict[str, Stored]


def _local(base: PurePosixPath, url_path: str) -> PurePosixPath:
    """The file of a relative URL path, below ``base``."""
    path = base / PurePosixPath(*(unquote(s) for s in url_path.split("/")))
    if ".." in path.parts or path.is_absolute():
        raise ValueError(f"{url_path} leaves the bundle")
    return path


def _read_json(path: Path) -> dict[str, object]:
    """A JSON object of the bundle format this addon reads."""
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("format") != FORMAT_VERSION:
        raise ValueError(
            f"{path}: not a format {FORMAT_VERSION} leanpyter file"
        )
    return data


def _stored_parts(
    base: PurePosixPath, files: dict[str, Stored]
) -> tuple[tuple[PurePosixPath, int, str], ...]:
    """The parts of stored files, with paths below ``base``."""
    return tuple(
        (_local(base, part["path"]), part["size"], part["sha256"])
        for entry in files.values()
        for part in entry["parts"]
    )


def bundle_parts(source: Path) -> tuple[tuple[PurePosixPath, int, str], ...]:
    """Every file of a bundle: its path, size, and SHA-256.

    The manifest itself comes first, without a size or hash to check.
    """
    manifest = cast(Manifest, _read_json(source / MANIFEST_NAME))
    root = PurePosixPath()
    first = ((PurePosixPath(MANIFEST_NAME), -1, ""),)
    parts = _stored_parts(root, manifest["files"])
    index_name = manifest.get("packIndex")
    if index_name is None:
        return (*first, *parts)
    index_path = _local(root, index_name)
    index = cast(PackIndex, _read_json(source / index_path))
    packs = _stored_parts(index_path.parent, index["packs"])
    return (*first, *parts, *packs)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(READ_BYTES), b""):
            digest.update(block)
    return digest.hexdigest()


def copy_bundle(source: Path, target: Path) -> None:
    """Checks every part of a bundle and copies the bundle to ``target``."""
    for relative, size, sha256 in bundle_parts(source):
        src = source / relative
        if size >= 0:
            actual = src.stat().st_size
            if actual != size:
                raise ValueError(
                    f"{src}: {actual} bytes, the bundle lists {size}"
                )
            if _sha256(src) != sha256:
                raise ValueError(f"{src}: SHA-256 differs from the bundle's")
        dest = target / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)


class LeanpyterAddon(BaseAddon):
    """Copies a leanpyter kernel bundle into the site at ``leanpyter/``."""

    __all__ = ["status", "build"]

    bundle_dir = Unicode(
        "",
        help=(
            "A leanpyter bundle directory, holding leanpyter-bundle.json, "
            "to check and copy into the site at leanpyter/. Relative to the "
            "lite dir."
        ),
    ).tag(config=True)

    @property
    def source(self) -> Path | None:
        if not self.bundle_dir:
            return None
        return Path(self.manager.lite_dir, self.bundle_dir).resolve()

    @property
    def target(self) -> Path:
        return Path(self.manager.output_dir, SITE_DIR)

    def status(self, manager: object) -> Iterator[dict[str, object]]:
        source = self.source or "(none)"
        yield self.task(
            name="bundle",
            actions=[lambda: print(f"    leanpyter bundle: {source}")],
        )

    def build(self, manager: object) -> Iterator[dict[str, object]]:
        source = self.source
        if source is None:
            return
        files = tuple(relative for relative, _, _ in bundle_parts(source))
        yield self.task(
            name="copy",
            doc="check the leanpyter bundle and copy it into the site",
            file_dep=[source / f for f in files],
            targets=[self.target / f for f in files],
            actions=[(copy_bundle, [source, self.target])],
        )
