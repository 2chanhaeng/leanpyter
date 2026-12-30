#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2154  # the callers read and set these variables
# What build.sh and libs.sh share: where the work directory is, and getting the WebAssembly build
# of Lean (see README.md). Sourced, not run; the caller sets `script` to its name for messages and
# `image` to a Docker image that has `zstd` before it calls `unpack_package`.
#
# Environment:
#   LEANPYTER_LEAN_WASM         the WebAssembly build of Lean: an https URL or a path of its
#                               .tar.zst package, or an unpacked package directory
#                               (default: DEFAULT_PACKAGE, this project's build)
#   LEANPYTER_LEAN_WASM_SHA256  the archive's SHA-256, checked when given; known for the default
#   LEANPYTER_WEB_BUILD_DIR     work directory (default: .lake/build/wasm)

# This project's WebAssembly build of Lean (script/wasm/ of the fork), for lean-toolchain.
DEFAULT_PACKAGE=https://github.com/2chanhaeng/lean4/releases/download/wasm-v4.37.1/lean-4.37.1-wasm32-fork-2463afe6daae.tar.zst
DEFAULT_PACKAGE_SHA256=c35cafc5babcb0d81b6f586686cdd2b524ae330b02f82385714c089b9dfcdf7c
ARCHIVE_SUFFIX=.tar.zst

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/.." && pwd)
package=${LEANPYTER_LEAN_WASM:-$DEFAULT_PACKAGE}
build_dir=${LEANPYTER_WEB_BUILD_DIR:-$repo/.lake/build/wasm}

log() { printf '==> [%4d s] %s\n' "$SECONDS" "$*"; }
die() {
  printf '%s: %s\n' "${script:-web}" "$*" >&2
  exit 1
}

sha256_of() {
  if command -v sha256sum > /dev/null; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# The SHA-256 the archive must have: the given one, or the default package's for its file name.
expected_sha256() {
  if [ -n "${LEANPYTER_LEAN_WASM_SHA256:-}" ]; then
    printf '%s' "$LEANPYTER_LEAN_WASM_SHA256"
  elif [ "$(basename "$1")" = "$(basename "$DEFAULT_PACKAGE")" ]; then
    printf '%s' "$DEFAULT_PACKAGE_SHA256"
  fi
}

# Runs a command in the Emscripten container as the calling user.
in_container() {
  docker run --rm --name "leanpyter-link-$$-$RANDOM" --user "$(id -u):$(id -g)" -e HOME=/tmp \
    "$@"
}

# Sets `archive` to a local copy of the package archive, downloading it if needed.
fetch_archive() {
  case $package in
    https://*)
      archive=$build_dir/download/$(basename "$package")
      if [ ! -f "$archive" ]; then
        log "downloading $package"
        mkdir -p "$build_dir/download"
        curl -fL --proto '=https' -o "$archive.part" "$package"
        mv "$archive.part" "$archive"
      fi
      ;;
    *)
      [ -f "$package" ] || die "$package is neither a file, a directory, nor an https URL"
      archive=$(cd "$(dirname "$package")" && pwd)/$(basename "$package")
      ;;
  esac
  case $archive in
    *"$ARCHIVE_SUFFIX") ;;
    *) die "$archive is not a $ARCHIVE_SUFFIX package" ;;
  esac
}

# Sets `lean` to the unpacked package, unpacking the archive once per SHA-256 with the `zstd` of
# the image `image`.
unpack_package() {
  if [ -d "$package" ]; then
    lean=$(cd "$package" && pwd)
    log "using the unpacked package $lean (no checksum to check)"
    return
  fi
  fetch_archive
  local sum expected name stamp
  sum=$(sha256_of "$archive")
  expected=$(expected_sha256 "$archive")
  if [ -z "$expected" ]; then
    log "no SHA-256 given for $archive; not checking it"
  elif [ "$sum" != "$expected" ]; then
    die "$archive has SHA-256 $sum, expected $expected"
  fi
  name=$(basename "$archive" "$ARCHIVE_SUFFIX")
  lean=$build_dir/lean/$name
  stamp=$build_dir/lean/$name.sha256
  if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$sum" ] && [ -d "$lean" ]; then
    return
  fi
  log "unpacking $archive"
  rm -rf "$lean" "$stamp"
  mkdir -p "$build_dir/lean"
  # shellcheck disable=SC2016  # expanded by the container's shell
  in_container -v "$(dirname "$archive"):/in:ro" -v "$build_dir/lean:/out" "$image" \
    sh -c 'zstd -dc "/in/$1" | tar -x -C /out' sh "$(basename "$archive")"
  [ -d "$lean" ] || die "$archive does not unpack to a directory $name"
  printf '%s\n' "$sum" > "$stamp"
}

