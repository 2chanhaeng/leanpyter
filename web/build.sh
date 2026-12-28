#!/usr/bin/env bash
# Builds the bundle of the JupyterLite kernel: links leanpyter's WebAssembly kernel against a
# WebAssembly build of Lean in Docker (link.sh) and packs it with `leanpyter-pack`. See README.md.
#
# Usage: web/build.sh (or `mise run web:build`)
#
# Environment:
#   LEANPYTER_LEAN_WASM         the WebAssembly build of Lean to link against: an https URL or a
#                               path of its .tar.zst package, or an unpacked package directory
#                               (default: DEFAULT_PACKAGE, this project's build)
#   LEANPYTER_LEAN_WASM_SHA256  the archive's SHA-256, checked when given; known for the default
#   LEANPYTER_WEB_BUILD_DIR     work directory (default: .lake/build/wasm)
#   LEANPYTER_WEB_BUNDLE        bundle directory to write, replacing it (default: <work>/bundle)
#   LEANPYTER_WEB_PACK_ARGS     more options for `leanpyter-pack bundle`, split at spaces
#   LEANPYTER_EMCACHE_VOLUME    Docker volume keeping Emscripten's system libraries
#                               (default: leanpyter-link-emcache)
set -euo pipefail

# This project's WebAssembly build of Lean (script/wasm/ of the fork), for lean-toolchain.
DEFAULT_PACKAGE=https://github.com/2chanhaeng/lean4/releases/download/wasm-v4.37.1/lean-4.37.1-wasm32-fork-3977f7097946.tar.zst
DEFAULT_PACKAGE_SHA256=770fd383bc707a7d7aa4ab6c24455ce2c2a7e13e94009d5662c8bf3e7641dd19
ARCHIVE_SUFFIX=.tar.zst
IMAGE_NAME=leanpyter-emsdk
EMSCRIPTEN_CACHE=/emsdk/upstream/emscripten/cache

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
package=${LEANPYTER_LEAN_WASM:-$DEFAULT_PACKAGE}
build_dir=${LEANPYTER_WEB_BUILD_DIR:-$repo/.lake/build/wasm}
volume=${LEANPYTER_EMCACHE_VOLUME:-leanpyter-link-emcache}

log() { printf '==> [%4d s] %s\n' "$SECONDS" "$*"; }
die() {
  printf 'web/build.sh: %s\n' "$*" >&2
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

build_image() {
  image=$IMAGE_NAME:$(git hash-object "$here/Dockerfile" | cut -c1-12)
  log "building the image $image"
  docker build --quiet -t "$image" -f "$here/Dockerfile" "$here" > /dev/null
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

# Sets `lean` to the unpacked package, unpacking the archive once per SHA-256.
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

# The githash in the header of an `.olean` file (bytes 40 to 79, NUL-padded).
olean_githash() {
  head -c 80 "$1" | tail -c 40 | tr -d '\0'
}

# Builds the Lean side natively and copies the C of `LeanpyterWeb` and every module it imports
# from this package to `<work>/c`; it must come from the same Lean commit as the package.
generate_c() {
  log "building LeanpyterWeb natively"
  (cd "$repo" && lake build LeanpyterWeb)
  local native packaged
  native=$(cd "$repo" && lean --githash)
  packaged=$(olean_githash "$lean/lib/lean/Init.olean")
  if [ "$native" != "$packaged" ]; then
    die "lean-toolchain's Lean is commit $native, but $lean was built from $packaged; the C of one does not work with the libraries of the other"
  fi
  local targets=(+LeanpyterWeb:c) module
  while IFS= read -r module; do
    targets+=("+$module:c")
  done < <(cd "$repo" && lake query +LeanpyterWeb:transImports)
  rm -rf "$build_dir/c"
  local ir=$repo/.lake/build/ir file
  while IFS= read -r file; do
    case $file in
      "$ir"/*) ;;
      *) die "unexpected C file $file" ;;
    esac
    mkdir -p "$build_dir/c/$(dirname "${file#"$ir"/}")"
    cp "$file" "$build_dir/c/${file#"$ir"/}"
  done < <(cd "$repo" && lake query "${targets[@]}")
}

link_module() {
  log "linking in Docker (Emscripten's cache: volume $volume)"
  in_container -v "$lean:/lean:ro" -v "$here:/web:ro" -v "$build_dir:/work" \
    -v "$volume:$EMSCRIPTEN_CACHE" "$image" bash /web/link.sh
}

pack_bundle() {
  local bundle=${LEANPYTER_WEB_BUNDLE:-$build_dir/bundle} packer=$repo/jupyterlite/src/packer/cli.ts
  local options=()
  read -r -a options <<< "${LEANPYTER_WEB_PACK_ARGS:-}"
  log "packing the bundle $bundle"
  rm -rf "$bundle"
  node "$packer" bundle --runtime "$build_dir/out" --lib "$lean/lib/lean" --out "$bundle" \
    ${options[@]+"${options[@]}"}
  node "$packer" verify "$bundle"
}

command -v docker > /dev/null || die "docker is required"
mkdir -p "$build_dir"
build_dir=$(cd "$build_dir" && pwd)
build_image
unpack_package
generate_c
link_module
pack_bundle
