# Browser build

`LeanpyterWeb` and _glue.c_ are the kernel without ZeroMQ, for a WebAssembly
build of Lean running in a Web Worker. The JupyterLite kernel in _jupyterlite/_
runs them. Upstream Lean stopped publishing WebAssembly builds after v4.15.0,
so this project links against its own build of Lean v4.37.1 for wasm32 (an
unofficial fork with `script/wasm/`, not a release of the Lean FRO).

The C files generated from these modules must come from the same Lean commit as
the runtime they are linked with. Lean records in compiled libraries which
parameters a function borrows, so C from another commit can link cleanly and
still corrupt memory when it runs.

## Building the bundle

```sh
mise run web:build   # web/build.sh
mise run web:site    # web/site.sh: a JupyterLite site with the bundle
mise run web:serve   # web/site.sh serve: that site at http://localhost:8000/lab/index.html
mise run web:e2e     # real Lean cells in headless Firefox; see jupyterlite/README.md
```

`web:build` needs Docker and the tools of _mise.toml_. It:

1. gets the WebAssembly build of Lean (see below), checks its SHA-256, and
   unpacks it into _.lake/build/wasm/lean/_;
2. runs `lake build LeanpyterWeb` natively and fails unless `lean --githash`
   is the githash in the package's `.olean` headers;
3. copies the C of `LeanpyterWeb` and of every module it imports from this
   package (`lake query +LeanpyterWeb:transImports`);
4. builds the image of _Dockerfile_ (`emscripten/emsdk:6.0.13`, pinned by
   digest) and runs _link.sh_ in it, which fails unless `emcc --version` is the
   `emcc:` line of the package's _share/lean/wasm/BUILD-INFO.txt_, compiles the C
   and _glue.c_, generates the interpreter's symbol table with the package's
   _wasm_symbols.py_ from Lean's archives and leanpyter's own, and links
   _leanpyter.mjs_ and _leanpyter.wasm_;
5. packs the bundle with `leanpyter-pack` into _.lake/build/wasm/bundle/_
   and verifies it.

Emscripten's system libraries are cached in the Docker volume
`leanpyter-link-emcache`; the first link builds them. On an arm64 Mac (Docker
Desktop, 10 CPUs) linking took about 2.5 minutes and packing about 5 more.

`web:site` builds a site from the bundle, the labextension of _jupyterlite/_,
the notebooks of _examples/_, and the JupyterLab settings of _overrides.json_
(a theme that follows the system's color scheme) into
_.lake/build/wasm/site/_, anew each time; `web:serve` serves it with
_jupyterlite/scripts/serve.ts_. Both run _build.sh_ first if there is no
bundle, and stop with what to do if Docker is not running.
_jupyterlite/README.md_ describes the site and when `web:serve` rebuilds it.

| Variable                     | Meaning                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `LEANPYTER_LEAN_WASM`        | The Lean package: an https URL or path of its `.tar.zst`, or an unpacked package directory |
| `LEANPYTER_LEAN_WASM_SHA256` | The archive's SHA-256, checked when given; known for the default package                   |
| `LEANPYTER_WEB_BUILD_DIR`    | The work directory (default _.lake/build/wasm_)                                            |
| `LEANPYTER_WEB_BUNDLE`       | The bundle to write, replacing it (default _bundle/_ in the work directory)                |
| `LEANPYTER_WEB_SITE`         | The site that `web:site` writes, replacing it (default _site/_ in the work directory)      |
| `LEANPYTER_WEB_PORT`         | The port that `web:serve` listens on, on 127.0.0.1 (default 8000)                          |
| `LEANPYTER_WEB_PACK_ARGS`    | More options for `leanpyter-pack bundle`, such as `--part-size`                            |
| `LEANPYTER_EMCACHE_VOLUME`   | The Docker volume of Emscripten's cache                                                    |

By default the build downloads this project's package, whose URL and SHA-256
are `DEFAULT_PACKAGE` and `DEFAULT_PACKAGE_SHA256` in _common.sh_. To link
against another build of Lean, set one variable, for example in
_mise.local.toml_:

```toml
[env]
LEANPYTER_LEAN_WASM = "/path/to/lean-4.37.1-wasm32-fork-<commit>.tar.zst"
```

The package must contain what the fork's `script/wasm/` packages: `lib/lean`
with `libInit.a`, `libStd.a`, `libLean.a`, `libleancpp.a`, `libleanrt.a`,
`libuv.a` and the `.olean` tree, `include/`, and `share/lean/wasm/` with
_BUILD-INFO.txt_ and _wasm_symbols.py_ (one that accepts `--no-entry`, which
older packages lack). Its Lean commit must be the one of
_lean-toolchain_, and its Emscripten version the one of _Dockerfile_.

## Building libraries

The bundle holds `Init`, `Std`, and `Lean`. A notebook that imports another
library needs that library's `.olean` files written by the same WebAssembly
build of Lean: those of native Lean are 64-bit, and the kernel does not read
them. _libs.sh_ compiles a Lake project and the packages it requires with the
package's `lean.js`:

```sh
web/libs.sh <project> [--out <tree>] [<target>...]
```

- `<project>` is a Lake project whose _lean-toolchain_ is this repository's.
  `<target>` is what `lake build` builds; by default the project's default
  targets.
- Lake is not built for WebAssembly, so the build runs in Docker
  (_libs/Dockerfile_: Node.js and the native Lake of the same release) with
  `lean.js` as Lake's `lean` (`LAKE_OVERRIDE_LEAN`, `LEAN_SYSROOT`). The
  project is mounted read-only and copied without its native build products
  into a work directory, _.lake/build/wasm/libs/<name>-<hash of its path>/_,
  which keeps what was built: a second run compiles only what changed.
- The result is one tree of the `.olean`, `.olean.server`, `.olean.private`,
  `.ilean`, `.ir`, and `.ir.sig` files of the project and of its packages,
  at `--out` (by default _lib/_ in the work directory), which is replaced.
  `leanpyter-pack packs --lib <tree> --external Init --external Std
  --external Lean` makes a pack of every library in it
  (_../jupyterlite/README.md_).
- Each `lean.js` process may take 4 GiB, so as many modules are compiled at
  once as Docker has CPUs and 4.3 GB of memory for each
  (`LEANPYTER_LIBS_JOBS` sets the number). A module that imports `Lean` starts
  at about 2 GiB, so the package's `lean.js` must be one that can grow to
  4 GiB (`-sMAXIMUM_MEMORY=4GB` in the fork's build); with a package whose
  `lean.js` stops at 2 GiB, such modules fail with an out-of-memory error.

It reads `LEANPYTER_LEAN_WASM`, `LEANPYTER_LEAN_WASM_SHA256`, and
`LEANPYTER_WEB_BUILD_DIR` as the build of the bundle does.

## Requests

JavaScript calls `leanpyter_web_boot` once, then `leanpyter_web_call_init` with
the settings, and `leanpyter_web_call` with a kind and the content of a Jupyter
request, both as C strings. It frees the returned string, which is JSON.

Settings are optional:

- `searchPath`: where the _.olean_ files are in the virtual file system.
- `snapshotLimit`: how many environments `%env` keeps. The default is 8.
- `memoryLimitBytes`, `importReserveBytes`, `memoryWarnBytes`: see below.

Kinds are `execute`, `is_complete`, `inspect`, `complete`, and `memory`.

A reply is `{"content": ...}`, the content of the Jupyter reply. `execute` adds
`metadata`, with the bytes in use after the cell as
`metadata.leanpyter.heapUsedBytes`, and `memory` answers with `heapUsedBytes`
and `cachedImports`. A request that cannot be served answers
`{"kernelError": ...}`.

The frontend builds the wire messages, sends `execute_input`, and implements
`stop_on_error`.

## Outputs

`Module.leanpyterEmit` gets JSON text for each output of a running cell:

- `{"type": "stream", "name": "stdout" or "stderr", "text": ...}`
- `{"type": "error", "ename": ..., "evalue": ..., "traceback": [...]}`

## Interrupts

The worker's thread is busy during a request, so another thread sets the flag:

```ts
Atomics.store(new Int32Array(memory.buffer), module._leanpyter_web_interrupt_flag() >> 2, 1);
```

This requires threads, so a single-threaded build cannot interrupt a cell. As in
the native kernel, imports and compiled code do not stop. In Firefox, a
kernel-checked `decide` stopped 1 s after the interrupt.

## Threads

Cells run on a thread of the session's own, and speculation (completion, hover)
on another, while the worker's thread polls; Lean's task manager has 4 workers
(`WORKERS` in _glue.c_). These threads are not given back while the session
lives. Emscripten frees the memory of a thread that ended, its 8 MiB stack and
its allocator's pages, and gives its Web Worker back to the pool only when the
worker's thread returns to the event loop. With a new thread for each request,
30 executions in a row in Node.js held 15 MiB more each and each took a Web
Worker. A task that a cell starts with `prio := .dedicated` still gets a thread
of its own, which costs as much until the call returns. Lean resets the count
of the kernel's heartbeats (`maxHeartbeats`) when a task starts, so the
session's threads reset it before each request.

A thread can only start while the worker's thread is blocked in a call if its
Web Worker already exists, so the module is linked with a pool of 12 workers and
`PTHREAD_POOL_SIZE_STRICT=2`, which makes a thread that does not fit fail to
start instead of waiting forever. Lean does not survive that failure: in
Firefox, a cell that waited for 8 tasks with `prio := .dedicated` ran, and one
with 32 killed the runtime.

The file system lives on the worker's thread. Other threads reach it through
Emscripten's proxying, which the worker's thread serves while it waits: 20
reads of _Init/Prelude.olean_ from a cell's thread took 3 ms in Firefox, and
`Lean.importModules` of `Init` (668 modules) 0.33 s. Imports still run on the
calling thread (`Session.importFirst` in _LeanpyterWeb/Api.lean_).

## Memory

The module's memory can grow to 4 GiB (`-sMAXIMUM_MEMORY=4GB`); Firefox 162
granted a shared memory of 65536 pages and refused one page more. Each distinct
import list reads its modules into that memory, and that memory is not given
back. A cell that does not belong to a `module` imports every part of every
module: the `.olean`, `.olean.server`, `.olean.private`, `.ir.sig`, and `.ir`
files, 260 MiB for `Init` and 1308 MiB for `Lean` with `Std` and `Init`. Measured
with the bundle of `mise run web:build`, `import Init` left 424 MiB in use and
`import Lean` alone 1833 MiB; in Firefox, `import Init` followed by
`import Lean` left 2217 MiB. Where memory runs out the runtime exits and all
state is lost, so:

- Cells importing the same modules with the same options share one environment.
- A cell that needs a new import is refused with the error name `MemoryLimit` when
  less than `importReserveBytes` would be left of `memoryLimitBytes` (4096 MiB).
  The JupyterLite kernel sets `importReserveBytes` to 1.5 times the files of the
  largest library with the libraries it needs, 1962 MiB for `Lean`; Lean's own
  default is 2048 MiB. Other cells keep working.
- A `stderr` notice appears once the memory in use passes `memoryWarnBytes`
  (3072 MiB).

The memory in use is what the allocator has taken from the address space: the
end of the heap less the free memory of emmalloc, which serves mimalloc
(`-sMALLOC=mimalloc`, as Lean's own build uses; mimalloc has no `mallinfo`).
Pages that mimalloc keeps after Lean frees them count as used, so this is an
upper bound.

Other allocations can still exhaust memory. `Module.onExit` and `Module.onAbort`
tell the frontend that the kernel died.

## Stack depth

Lean's threads have 8 MiB of stack in linear memory, and the worker's thread
8 MiB (`-sSTACK_SIZE`), but the frames of wasm functions are on the JavaScript
engine's own stack, which is much smaller: about 1 MiB in a Firefox Web Worker
and 4 MiB in a Node.js worker thread. The Lean build checks that stack too
(`check_stack` in the fork's _src/runtime/stackinfo.cpp_), so where native Lean
checks for deep recursion, a cell that recurses too deeply fails with Lean's
error and the session goes on:

- `#eval` of a recursive function: `deep recursion was detected at
  'interpreter'`, with the 16 innermost calls;
- the kernel, as in `decide +kernel`: `(kernel) deep recursion detected`;
- tactics: `maximum recursion depth has been reached` (`maxRecDepth`), as
  natively.

Raising `--tstack` or `maxRecDepth`, as the first two errors suggest, does not
help here. In Firefox 162, once its code had warmed up, `#eval` ran a function
recursing 6028 times (6222 failed) and `decide +kernel` folded `List.range 1948`
(2024 failed); under Node.js the limits were 15156 and 8187. Natively these
cells run up to a million recursions. Compiled code does not check its stack,
as natively, where such recursion ends the process. And an `IO` action that
`#eval` runs is not evaluated where the error can be caught: if it recurses too
deeply in the interpreter, the runtime stops, as native `lean` does.

## Known problems

These come from Lean or the browser and cannot be fixed here:

- Recursion fails at far smaller depths than natively, and too deep recursion
  in compiled code or in an `IO` action of `#eval` still stops the runtime
  (see above).
- A panic such as an integer overflow in the runtime exits it.
- Tactics that start another program, such as `bv_decide`, fail with an error.
- The `.olean` files are held twice: in the worker's JavaScript memory (MEMFS)
  and, once imported, in the WebAssembly memory. After `import Init` and
  `import Lean`, all Firefox processes together used 3.1 to 6.1 GiB of
  resident memory in different runs, 1.7 GiB of it before the kernel started.

## Missing modules

An import of a module whose files are not in the virtual file system fails with
`metadata.leanpyter.missingModule`, holding the module or the first component of
its name. The frontend can fetch the files and run the cell again.
