#!/usr/bin/env bash
# Compiles leanpyter's generated C and glue.c with Emscripten and links them with the WebAssembly
# build of Lean into the ES module that the JupyterLite kernel loads. Runs in the container made
# from Dockerfile; started by build.sh, which prepares the inputs. See README.md.
#
# Mounts: the Lean package at $LEAN (read-only), this directory at $WEB (read-only), and the work
# directory at $WORK, holding the C files in c/; writes obj/ and out/ there.
set -euo pipefail

LEAN=${LEAN:-/lean}
WEB=${WEB:-/web}
WORK=${WORK:-/work}
JOBS=${JOBS:-$(nproc)}

# What JavaScript calls; see README.md.
EXPORTS=(leanpyter_web_boot leanpyter_web_call_init leanpyter_web_call leanpyter_web_interrupt_flag)
# The archives of Lean, in link order, and those whose code the interpreter may look up by name.
LEAN_ARCHIVES=(libInit.a libStd.a libLean.a)
RUNTIME_ARCHIVES=(libleancpp.a libleanrt.a)
# Code generation flags of the package's libraries (BUILD-INFO.txt); objects with other atomics or
# exception handling settings do not link with them.
ABI_FLAGS=(-pthread -fwasm-exceptions)
CFLAGS=(-O3 -DNDEBUG -I"$LEAN/include" "${ABI_FLAGS[@]}" -fPIC -fstack-clash-protection
  -ffp-contract=off -Wno-unused-command-line-argument)
# Shadow stack of the runtime's main thread, the kernel's worker, which boots Lean and imports
# modules; Lean's own threads get 8 MiB (LEAN_DEFAULT_THREAD_STACK_SIZE).
STACK_SIZE=8MB
# Threads that can exist at once: the task manager's workers (WORKERS in glue.c), a cell's or a
# speculation's thread, an abandoned speculation's, and room for tasks that block. A thread cannot
# start while the worker is blocked in a call unless its Web Worker already exists.
PTHREAD_POOL_SIZE=12

log() { printf '==> [%4d s] %s\n' "$SECONDS" "$*"; }

# The `emcc` line of BUILD-INFO.txt must name the running Emscripten.
check_emscripten() {
  local info=$LEAN/share/lean/wasm/BUILD-INFO.txt expected actual flag
  expected=$(sed -n 's/^emcc: //p' "$info")
  actual=$(emcc --version 2> /dev/null | head -n 1)
  if [ "$expected" != "$actual" ]; then
    printf 'link.sh: the package was built with\n  %s\nbut this container has\n  %s\n' \
      "$expected" "$actual" >&2
    exit 1
  fi
  for flag in "${ABI_FLAGS[@]}" -sMALLOC=mimalloc; do
    if ! grep -q -- "^ldflags=.* $flag " "$info"; then
      echo "link.sh: $info does not list $flag; update link.sh for this package" >&2
      exit 1
    fi
  done
}

compile_c() {
  log "compiling $(find "$WORK/c" -name '*.c' | wc -l) C files of leanpyter"
  rm -rf "$WORK/obj" "$WORK/out"
  mkdir -p "$WORK/obj/lean" "$WORK/out"
  (cd "$WORK/c" && find . -type d -print0) | (cd "$WORK/obj/lean" && xargs -0 mkdir -p)
  (cd "$WORK/c" && find . -name '*.c' -print0) |
    xargs -0 -P "$JOBS" -I '{}' emcc -c "${CFLAGS[@]}" "$WORK/c/{}" -o "$WORK/obj/lean/{}.o"
  emcc -c "${CFLAGS[@]}" -Wall -Wextra -Werror "$WEB/glue.c" -o "$WORK/obj/glue.o"
  find "$WORK/obj/lean" -name '*.o' -print0 | sort -z |
    xargs -0 emar rcs "$WORK/obj/libleanpyterweb.a"
}

# The interpreter's table of compiled Lean code, now with leanpyter's, and the export list.
symbol_table() {
  log "generating the symbol table"
  local lean=() runtime=() name
  for name in "${LEAN_ARCHIVES[@]}"; do lean+=("$LEAN/lib/lean/$name"); done
  lean+=("$WORK/obj/libleanpyterweb.a")
  for name in "${RUNTIME_ARCHIVES[@]}"; do runtime+=("$LEAN/lib/lean/$name"); done
  # `--no-entry`: this module has no `main` (see `link`)
  (cd "$WORK/obj" && python3 -I "$LEAN/share/lean/wasm/wasm_symbols.py" \
    --nm "$EMSDK/upstream/bin/llvm-nm" --table symbols.c --exports exports.json \
    --lean "${lean[@]}" --runtime "${runtime[@]}" --extra-export "${EXPORTS[@]}" --no-entry)
  emcc -c -O1 "${ABI_FLAGS[@]}" -fPIC "$WORK/obj/symbols.c" -o "$WORK/obj/symbols.o"
}

link() {
  log "linking"
  # shellcheck disable=SC2054  # commas separate the names of one setting
  local settings=(
    # what the loader expects; see jupyterlite/README.md
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker,node --no-entry
    # The module arguments the loader passes. Since Emscripten 6.0 `wasmBinary` must be listed,
    # or the runtime fetches the binary itself. Without `noExitRuntime` (default true), a build
    # with threads exits after the first call that returns to the event loop.
    -sINCOMING_MODULE_JS_API=wasmBinary,locateFile,onAbort,onExit,print,printErr,noExitRuntime
    -sEXPORTED_FUNCTIONS=@"$WORK/obj/exports.json"
    # `ENV`, `lengthBytesUTF8`, and `stringToUTF8` are used by `EM_ASM` code of the runtime
    -sEXPORTED_RUNTIME_METHODS=FS,ENV,UTF8ToString,lengthBytesUTF8,stringToUTF8,stringToNewUTF8,HEAPU8,wasmMemory
    -sFORCE_FILESYSTEM=1
    # memory and threads
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=4GB -sMALLOC=mimalloc
    # an exhausted pool fails `pthread_create` instead of waiting for the blocked worker
    -sSTACK_SIZE="$STACK_SIZE" -sPTHREAD_POOL_SIZE="$PTHREAD_POOL_SIZE" -sPTHREAD_POOL_SIZE_STRICT=2
    # as `lean.js`: the interpreter finds the runtime's C functions with `dlsym`, and the
    # Emscripten build of libuv leaves symbols undefined
    -sMAIN_MODULE=2 -sERROR_ON_UNDEFINED_SYMBOLS=0 -sDEFAULT_TO_CXX=1
  )
  local archives=() name
  for name in "${RUNTIME_ARCHIVES[@]}" "${LEAN_ARCHIVES[@]}" libuv.a; do
    archives+=("$LEAN/lib/lean/$name")
  done
  local objects
  mapfile -d '' objects < <(find "$WORK/obj/lean" -name '*.o' -print0 | sort -z)
  emcc -O3 -flto "${ABI_FLAGS[@]}" "${settings[@]}" \
    "${objects[@]}" "$WORK/obj/glue.o" "$WORK/obj/symbols.o" "${archives[@]}" \
    -o "$WORK/out/leanpyter.mjs"
  ls -l "$WORK/out"
}

check_emscripten
compile_c
symbol_table
link
