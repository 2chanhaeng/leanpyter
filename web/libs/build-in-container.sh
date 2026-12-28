#!/usr/bin/env bash
# Compiles a Lake project with the WebAssembly `lean.js` inside the container made from
# `Dockerfile`; started by ../libs.sh, with what `lake build` is to build as arguments.
#
# Mounts: the Lean package at /home/lean and the project at /project (both read-only), the work
# directory at /home/work, and the tree to write at /home/out. `lean.js` can only access host
# directories below /home and /tmp.
set -euo pipefail

LEAN=/home/lean
PROJECT=/project
WORK=/home/work/project
OUT=/home/out
NATIVE_LAKE=/opt/lean-native/bin/lake
# The most memory one `lean.js` process takes, in MB: 4 GB of WebAssembly memory and Node.js itself.
# A module that imports `Lean` starts at about 2 GB, and a long one was seen to take 3.2 GB.
JOB_MB=4352
# What is kept free for Lake and the rest, in MB
RESERVED_MB=2048
# The files of a library that the kernel or the packer reads; Lake's hashes and traces are left out
LIBRARY_FILES=('*.olean' '*.olean.server' '*.olean.private' '*.ilean' '*.ir' '*.ir.sig')

# Memory available to the build in MB: the container's limit if it has one, at most what is free
available_mb() {
  local free limit
  free=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)
  limit=$(cat /sys/fs/cgroup/memory.max 2> /dev/null || echo max)
  if [ "$limit" != max ] && [ $((limit / 1048576)) -lt "$free" ]; then
    free=$((limit / 1048576))
  fi
  echo "$free"
}

# Modules compiled at once: one per CPU, as long as each can have JOB_MB
default_jobs() {
  local by_memory=$((($(available_mb) - RESERVED_MB) / JOB_MB)) cpus
  cpus=$(nproc)
  local jobs=$((cpus < by_memory ? cpus : by_memory))
  echo $((jobs < 1 ? 1 : jobs))
}
jobs=${LEANPYTER_LIBS_JOBS:-}
jobs=${jobs:-$(default_jobs)}

# The copy keeps what `lean.js` built before; what the host's native Lean built is left out, as
# its `.olean` files are 64-bit.
mkdir -p "$WORK"
rsync -a --delete --exclude='.lake/build/' --exclude='__pycache__/' --exclude='.DS_Store' \
  "$PROJECT/" "$WORK/"

cd "$WORK"
# The native Lake with `lean.js` as its `lean` (`bin/lean` of the package runs it with Node.js).
# One Lean worker thread per process (`-j1`) halves its memory and does not change the output.
export LAKE_OVERRIDE_LEAN=true LEAN_SYSROOT=$LEAN LEAN_NUM_THREADS=$jobs LEAN_WASM_LEAN_OPTIONS=-j1
echo "lake build $* ($jobs jobs)"
"$NATIVE_LAKE" build "$@"

# One tree of the libraries of the project and of its packages
includes=(--include='*/')
for pattern in "${LIBRARY_FILES[@]}"; do includes+=(--include="$pattern"); done
find "$OUT" -mindepth 1 -delete
while IFS= read -r tree; do
  rsync -a --prune-empty-dirs "${includes[@]}" --exclude='*' "$tree/" "$OUT/"
done < <(find "$WORK/.lake" -type d -path '*/.lake/build/lib/lean' | sort)
