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

IMAGE_NAME=leanpyter-emsdk
EMSCRIPTEN_CACHE=/emsdk/upstream/emscripten/cache

script=web/build.sh
# shellcheck source=web/common.sh
. "$(dirname "$0")/common.sh"
volume=${LEANPYTER_EMCACHE_VOLUME:-leanpyter-link-emcache}

build_image() {
  image=$IMAGE_NAME:$(git hash-object "$here/Dockerfile" | cut -c1-12)
  log "building the image $image"
  docker build --quiet -t "$image" -f "$here/Dockerfile" "$here" > /dev/null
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
