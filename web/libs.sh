#!/usr/bin/env bash
# Builds the libraries of a Lake project for the browser: the WebAssembly `lean.js` of the Lean
# package compiles the project and the packages it requires, driven by the native Lake of the same
# release in Docker (libs/Dockerfile), so that their `.olean` files are 32-bit, as the kernel reads
# them. The result is one tree of `.olean` files, which `leanpyter-pack` packs. See README.md.
#
# Usage: web/libs.sh <project> [--out <tree>] [<target>...]
#   <project>   a Lake project whose lean-toolchain is this repository's
#   --out       where the tree is written, replacing it (default: <work>/libs/<name>/lib)
#   <target>    what `lake build` builds (default: the project's default targets)
#
# Environment: those of common.sh, and
#   LEANPYTER_LIBS_JOBS   how many modules are compiled at once (default: one per CPU of Docker, as
#                         long as each can have 4.3 GB of its memory)
set -euo pipefail

IMAGE_NAME=leanpyter-libs
TOOLCHAIN_FILE="lean-toolchain"

script=web/libs.sh
# shellcheck source=web/common.sh
. "$(dirname "$0")/common.sh"

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
}

project=
out=
targets=()
while [ $# -gt 0 ]; do
  case $1 in
    --out)
      [ $# -ge 2 ] || usage
      out=$2
      shift 2
      ;;
    -h | --help) usage ;;
    -*) die "unknown option $1" ;;
    *)
      if [ -z "$project" ]; then project=$1; else targets+=("$1"); fi
      shift
      ;;
  esac
done
[ -n "$project" ] || usage
[ -d "$project" ] || die "$project is not a directory"
project=$(cd "$project" && pwd)

# The image has the native Lake of the toolchain, which must be the one of the Lean package.
build_image() {
  local toolchain
  [ -f "$project/$TOOLCHAIN_FILE" ] || die "$project has no $TOOLCHAIN_FILE"
  toolchain=$(tr -d '[:space:]' < "$project/$TOOLCHAIN_FILE")
  if [ "$toolchain" != "$(tr -d '[:space:]' < "$repo/$TOOLCHAIN_FILE")" ]; then
    die "$project is for $toolchain, but the browser's Lean is $(cat "$repo/$TOOLCHAIN_FILE"); the .olean files of one are not read by the other"
  fi
  image=$IMAGE_NAME:$(printf '%s %s' "$(git hash-object "$here/libs/Dockerfile")" "$toolchain" | git hash-object --stdin | cut -c1-12)
  log "building the image $image (Node.js and the native Lake of $toolchain)"
  docker build --quiet -t "$image" --build-arg "LEAN_TOOLCHAIN=$toolchain" -f "$here/libs/Dockerfile" "$here/libs" > /dev/null
}

# The work directory of a project: its name and a hash of its path, so that two projects of the
# same name do not share one. Build products stay there, and a second run builds what changed.
work_of() {
  printf '%s/libs/%s-%s' "$build_dir" "$(basename "$project")" "$(printf '%s' "$project" | git hash-object --stdin | cut -c1-8)"
}

command -v docker > /dev/null || die "docker is required"
mkdir -p "$build_dir"
build_dir=$(cd "$build_dir" && pwd)
build_image
unpack_package
work=$(work_of)
out=${out:-$work/lib}
mkdir -p "$work" "$out"
out=$(cd "$out" && pwd)

log "compiling $project with lean.js in Docker (work directory: $work)"
# `lean.js` reads and writes only below /home and /tmp, so everything it touches is mounted there.
in_container -e "LEANPYTER_LIBS_JOBS=${LEANPYTER_LIBS_JOBS:-}" \
  -v "$lean:/home/lean:ro" -v "$project:/project:ro" -v "$here/libs:/libs:ro" \
  -v "$work:/home/work" -v "$out:/home/out" "$image" \
  bash /libs/build-in-container.sh ${targets[@]+"${targets[@]}"}
log "wrote $(find "$out" -name '*.olean' | wc -l | tr -d ' ') modules to $out"
