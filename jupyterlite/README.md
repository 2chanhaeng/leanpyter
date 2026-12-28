# leanpyter for JupyterLite

A [JupyterLite] kernel that runs Lean 4 notebooks in the browser, with no
server: it drives the WebAssembly build of leanpyter (_../web/_,
_../LeanpyterWeb/_) in a Web Worker. A static site gets a “Lean 4” kernel
that elaborates cells, completes, shows hovers, and interrupts, like the
native kernel.

`mise run web:build` in the repository links the real bundle against a
WebAssembly build of Lean 4.37.1 (_../web/README.md_). The unit and
integration tests here run against a mock of the Emscripten module that
implements the contract of _../web/README.md_; `mise run web:e2e` runs real
Lean in headless Firefox. [What the wasm bundle must
provide](#what-the-wasm-bundle-must-provide) is what the loader expects of the
link step.

[JupyterLite]: https://jupyterlite.readthedocs.io/

## Contents

- _src/index.ts_: the JupyterLite plugin. Registers the `leanpyter`
  kernelspec and routes the interrupt button to Lean kernels.
- _src/kernel.ts_, _src/core.ts_, _src/messages.ts_: the kernel. Builds
  the messages the WebAssembly kernel leaves to the frontend.
- _src/session.ts_, _src/protocol.ts_: the page's side of the worker.
- _src/worker/_: the worker. Loads and checks the bundle, boots Lean, runs
  requests, and unpacks packs.
- _src/bundle/_: the bundle format, downloading with integrity checks and
  caching, and unpacking.
- _src/packer/_: `leanpyter-pack`, the build-time command that turns the
  Emscripten output and `lib/lean` trees into a bundle.
- _jupyterlite_leanpyter_kernel/_: the Python package. It ships the
  prebuilt labextension and a `jupyter lite build` addon that copies a
  bundle into the site.
- _scripts/serve.ts_: a static server that sends the isolation headers, for
  local development.
- _test/_: unit and integration tests on the mock module. _test/e2e/_
  runs the kernel in headless Firefox, on the mock module (_firefox.ts_) or
  on a real bundle (_lean.ts_).

## Browser requirements

The kernel needs cross-origin isolation, module workers that start nested
workers, and gzip `DecompressionStream`: Firefox 114, Chrome 92, Safari
16.4, or later. The real bundle was only tested in headless Firefox 162 on
macOS (arm64); `import Lean` needs about 2.2 GiB of WebAssembly memory and
several GiB in all, so devices with little memory may not manage it.

## Building and testing

Node and npm come from mise (_../mise.toml_); the Python tools come from uv.

```sh
cd jupyterlite
mise exec -- npm ci
mise exec -- npm run lint      # type-check the page, worker, and Node code
mise exec -- npm test          # unit and integration tests on the mock module
mise exec -- npm run build     # lib/ and the labextension
mise exec -- uv sync           # .venv with jupyterlite-core and this package
mise exec -- oxfmt .           # format
```

`npm run build` writes the prebuilt labextension to
_jupyterlite_leanpyter_kernel/labextension/_ with `@jupyter/builder`,
without Python. `uv sync` installs it into _.venv_ together with
`jupyterlite-core` and `jupyter-server`, which `jupyter lite build` needs to
add notebooks to a site; after rebuilding, run
`mise exec -- uv sync --reinstall-package jupyterlite-leanpyter-kernel`.
`uv build` builds a wheel, running `npm run build` first if the
labextension is missing.

The integration tests run the worker's code in a Node worker thread with
the mock module, so cells really run on another thread and interrupts go
through a `SharedArrayBuffer`.

To try the kernel in a real browser on the mock module, build a mock bundle
and a site, then run the Firefox check:

```sh
mise exec -- npm run e2e:bundle -- /tmp/mock-bundle
mkdir /tmp/site && cd /tmp/site
echo '{"jupyter-config-data": {"exposeAppInBrowser": true}}' > jupyter-lite.json
<checkout>/jupyterlite/.venv/bin/jupyter lite build --LeanpyterAddon.bundle_dir=/tmp/mock-bundle
cd <checkout>/jupyterlite
mise exec -- npm run e2e:firefox -- /tmp/site/_output
```

It serves the site with _scripts/serve.ts_, starts headless Firefox with
WebDriver BiDi, starts a `leanpyter` kernel through JupyterLab's service
manager, and checks executions, a pack loaded for an import, the retry after
a missing module, an interrupt from the kernel's `interrupt()`, the memory
refusal, a runtime death, and a restart. It stops the server and Firefox
when done.

### Real Lean in Firefox

```sh
mise run web:e2e   # in the repository; builds the bundle first if there is none
```

builds the labextension, installs it into _.venv_, builds a site with the
bundle of `mise run web:build` in a temporary directory, and runs
_test/e2e/lean.ts_ on it in headless Firefox: `#eval`, `import Lean`, proofs
by `simp`, `omega`, and `decide`, an error with its position and the request
queued behind it, completion, a hover with goals, `%env`, an interrupt, a
restart, cells that recurse deeply or start many threads, the code cells of
_../examples/en/_ compared with their stored outputs, and a second visit that
reads the bundle from the cache. It prints what it measured. Run it directly
with `node test/e2e/lean.ts --bundle <dir> [--site <dir>]`.

## Building a bundle

A bundle is a directory that the site serves:

```text
leanpyter/
  leanpyter-bundle.json       manifest
  leanpyter.mjs               Emscripten entry module, one file
  leanpyter.wasm.000, ...     WebAssembly binary, gzip, in parts
  packs/index.json            pack index
  packs/Init-000.bin, ...     one pack per library, gzip, in parts
```

`leanpyter-pack` builds it from the Emscripten output and the `lib/lean`
trees of the same Lean build:

```sh
mise exec -- node src/packer/cli.ts bundle \
  --runtime <emscripten-output-dir> \
  --lib <wasm-lean>/lib/lean [--lib <project>/.lake/build/lib/lean ...] \
  --out bundle
mise exec -- node src/packer/cli.ts verify bundle
```

`npm run build:packer` bundles the command into _dist/leanpyter-pack.mjs_,
which needs only Node.

- Every top-level library (`Init`, `Std`, `Lean`, `Lake`, ...) becomes a
  pack of its `.olean`, `.olean.server`, `.olean.private`, `.ir.sig`, and
  `.ir` files. A cell is not a `module`, so Lean reads all five parts of
  every module it imports: without `.olean.private` (or `.olean.server`)
  the import fails, and without `.ir` `#eval` cannot compile code that uses
  the library (“depends on declaration ... which has no executable code”).
  `--library` limits the packs; `--extension` changes the file types.
- The libraries a pack needs are read from the `directImports` of its
  `.ilean` files; `--requires Lib=A,B` adds more. A requirement on a library
  that is not packed in the same run is dropped, unless `--external <name>`
  says that the library is packed elsewhere: `leanpyter-pack packs`, which
  only writes packs to add to a bundle, is told the bundle's packs that way
  (`--external Init --external Std --external Lean`), so that the page
  loads them first.
- The Lean version and githash come from the `.olean` headers, which must
  all agree. `.olean` files only load in the Lean build that wrote them, so
  they must come from the WebAssembly build of Lean, not a native one.
- Files are gzip-compressed and cut into parts of at most 20 MiB
  (`--part-size`), below the 25 MiB file limit of Cloudflare Pages.
  `--no-gzip` stores them as they are.
- `--include <name>` copies another file of the runtime directory whole,
  for a runtime that loads more files by URL.
- `verify` checks every part, every decoded file, and every `.olean` file
  with the same code the worker uses.

For Lean 4.37.1 the binary (129.5 MiB) became 22.7 MiB in two parts, and
the packs `Init` (3390 files, 280.6 MiB) 124.6 MiB in 7 parts, `Std` (2520
files, 229.0 MiB) 98.9 MiB in 5, and `Lean` (6510 files, 927.7 MiB) 365.3
MiB in 19. `import Lean` thus downloads 611 MiB once.

## Assembling a site

Install this package (from a wheel, or `uv sync` here) next to
`jupyterlite-core`, and give the addon the bundle:

```sh
jupyter lite build --LeanpyterAddon.bundle_dir=bundle --output-dir _output
```

or in _jupyter_lite_config.json_:

```json
{ "LeanpyterAddon": { "bundle_dir": "bundle" } }
```

The addon checks the size and SHA-256 of every part, fails the build if one
differs, and copies the bundle to _\_output/leanpyter/_, where the kernel
looks for it by default. Without the addon, copy the bundle directory there
yourself.

In the repository, `mise run web:site` (_../web/site.sh_) builds the
labextension, installs this package into _.venv_, and builds a site this
way into _../.lake/build/wasm/site/_ (`LEANPYTER_WEB_SITE`, see
_../web/README.md_), from the bundle of `mise run web:build`, which it builds
first if there is none. It builds the site anew each time and adds the
notebooks of _../examples/_ (`--contents`), so the file browser shows _en/_
and _ko-kr/_. Their outputs are those of the native kernel, and the browser
gives the same, except for two cells of _00-tutorial.ipynb_: the import of
leanpyter's own modules fails, as the bundle holds only `Init`, `Std`, and
`Lean`, and `%env` lists 8 environments instead of 32. Run All stops at that
import, since JupyterLite cancels the cells queued behind a failed one.

The site's theme follows the system's light or dark color scheme, as
_../web/overrides.json_ turns on JupyterLab's `adaptive-theme` setting. A
visitor who wants a fixed theme turns off “Synchronize with System Settings”
under Settings → Theme and then picks a theme there; the browser keeps the
choice.

### Serving

Lean's runtime runs threads on `SharedArrayBuffer`, so every page must be
cross-origin isolated. The host must send these headers with every file of
the site, the pages, scripts, workers, and the bundle:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Files from another origin then need CORS headers. Without isolation the
kernel starts, answers `kernel_info`, and fails every execution with a
message that says what to configure. The kernel does not use JupyterLite's
service worker. An iframe that embeds the site needs
`allow="cross-origin-isolated"`, and the page around it must be isolated
too.

For local development:

```sh
mise exec -- node scripts/serve.ts _output --port 8000
```

serves _\_output_ at <http://localhost:8000/> with these headers and prints
the page to open, _/lab/index.html_. `jupyter lite serve` sends extra headers
only with tornado installed.

In the repository, `mise run web:serve` serves the site of `web:site` this
way on port `LEANPYTER_WEB_PORT` (8000) until Ctrl+C. It builds the site
first if it is missing, or if its bundle manifest (which lists the SHA-256
of every other file of the bundle), its labextension, its notebooks, or its
_overrides.json_ differ from those in the checkout; otherwise it starts at
once. After other changes, such as to _pyproject.toml_, run
`mise run web:site`.

## Settings

The kernel reads `litePluginSettings` of _jupyter-lite.json_ under
`@leanpyter/jupyterlite-kernel:kernel`. All are optional.

| Setting              | Default        | Meaning                                                                                          |
| -------------------- | -------------- | ------------------------------------------------------------------------------------------------ |
| `bundleUrl`          | `"leanpyter/"` | The bundle directory, relative to the site's base URL. Must be on the site's origin.             |
| `preload`            | `["Init"]`     | Packs loaded right after Lean boots. Every cell needs `Init`.                                    |
| `cache`              | `true`         | Keep downloaded parts in the Cache API.                                                          |
| `searchPath`         | `"/lib/lean"`  | Where packs are unpacked, passed to Lean.                                                        |
| `snapshotLimit`      | Lean's default | Passed to `leanpyter_web_call_init`.                                                             |
| `memoryLimitBytes`   | Lean's default | Passed to `leanpyter_web_call_init`.                                                             |
| `importReserveBytes` | from the packs | Passed to `leanpyter_web_call_init`; by default 1.5 × the largest library with its requirements. |
| `memoryWarnBytes`    | Lean's default | Passed to `leanpyter_web_call_init`.                                                             |

To run a site on another build of the runtime, serve that bundle anywhere
on the site and point the kernel at it, without rebuilding anything:

```json
{
  "jupyter-config-data": {
    "litePluginSettings": {
      "@leanpyter/jupyterlite-kernel:kernel": { "bundleUrl": "builds/lean-4.37/" }
    }
  }
}
```

The bundle must be on the site's own origin: Lean's threads are workers
started from the bundle's script, and browsers start workers only from the
page's origin. A GitHub release URL never works, since it sends no CORS
headers either.

## How it works

The plugin registers the kernelspec `leanpyter` (“Lean 4”, language
`lean4`, `interrupt_mode: "message"`), as the native kernel names it. Each
kernel starts a module worker (_lib/leanpyter.worker.js_), which:

1. fetches _leanpyter-bundle.json_ and the pack index, and checks them;
2. downloads the parts of the WebAssembly binary, from the cache when it
   holds them, checking each part's SHA-256 and the decoded file's;
3. checks and imports the entry module, and creates the runtime with the
   binary as `wasmBinary`;
4. calls `leanpyter_web_boot` and `leanpyter_web_call_init`, checks that the
   runtime's githash is the manifest's, and posts the shared memory and the
   interrupt flag's address to the page;
5. loads the `preload` packs.

`kernel_info` names the build: “leanpyter 0.1.0 in the browser (Lean
4.37.1, githash 6be762c4…)”.

Requests run one at a time. An execution sends `execute_input`, waits for
Lean and for the packs of `Init` and the libraries its header imports,
showing download progress in the cell, and calls `leanpyter_web_call` in the
worker. Streams from `Module.leanpyterEmit` are forwarded as they come;
error outputs wait for the reply. When the reply's
`metadata.leanpyter.missingModule` names a library whose pack is not loaded
yet, the kernel loads it and runs the cell again without showing the first
error. The `execute_reply` carries Lean's content and metadata unchanged,
including `user_expressions`, the `MemoryLimit` error, and the memory
notice. A failed execution with `stop_on_error` aborts the executions queued
behind it.

**Packs** are cached by URL and SHA-256 in the Cache API, so a restarted
kernel or a new visit reads them from disk; the browser may still evict
them. When the Cache API is unavailable or full, as in a Firefox private
window, parts are only downloaded. A pack is written to the runtime's file
system in one step after all its files are checked, so Lean never sees part
of a library.

**Interrupts** set the flag that `leanpyter_web_interrupt_flag` returns,
with `Atomics.store` from the page while the worker is busy. JupyterLite
0.9 only cancels the queue when the interrupt button is pressed, and does
not tell the kernel. The plugin therefore wraps the `interrupt` method of
the `IKernelClient` instance: for a Lean kernel it sets the flag, then lets
JupyterLite cancel the queue as before. The kernel also answers
`interrupt_request` messages, in case JupyterLite delivers them later.
Interrupting while a cell waits for a download ends the wait.

**Death**: when the runtime aborts (`Module.onAbort`), exits, or throws out
of a call, the worker reports it with the runtime's last stderr lines, the
page terminates the worker, and every execution fails with `KernelDied` and
the advice to restart. A restart terminates the worker and starts a new
one, which reads the bundle from the cache.

## Bundle format

Format 1. Paths are relative URLs: bundle files relative to the manifest,
pack parts relative to the index; `..`, absolute paths, and URLs are
refused.

```json
{
  "format": 1,
  "lean": { "version": "4.37.1", "githash": "6be762c4…" },
  "entry": "leanpyter.mjs",
  "wasm": "leanpyter.wasm",
  "packIndex": "packs/index.json",
  "files": {
    "leanpyter.wasm": {
      "encoding": "gzip",
      "size": 52428800,
      "sha256": "<SHA-256 of the decoded file>",
      "parts": [
        { "path": "leanpyter.wasm.000", "size": 20971520, "sha256": "<SHA-256 of the part>" },
        { "path": "leanpyter.wasm.001", "size": 1234567, "sha256": "…" }
      ]
    }
  }
}
```

The entry module must be one unencoded part at its own path, as the worker
imports it by URL. The index lists packs the same way, with the libraries
each one requires and the offset, size, and SHA-256 of each file in its
decoded content:

```json
{
  "format": 1,
  "lean": { "version": "4.37.1", "githash": "6be762c4…" },
  "packs": {
    "Std": {
      "encoding": "gzip",
      "size": 101061234,
      "requires": ["Init"],
      "parts": [{ "path": "Std-000.bin", "size": 20971520, "sha256": "…" }],
      "files": [{ "path": "Std.olean", "offset": 0, "size": 5120, "sha256": "…" }]
    }
  }
}
```

## What the wasm bundle must provide

The loader relies on the following; the mock in _test/mock/emscripten.ts_
implements the same interface. _../web/link.sh_ links the real bundle this
way, with Emscripten 6.0.13; the settings are its own.

**Output.** An ES module factory and a separate binary:

- `-sMODULARIZE=1 -sEXPORT_ES6=1`: the entry module's default export is a
  function that takes the module arguments below and returns a promise of
  the runtime. The packer's `--entry` (default `leanpyter.mjs`) and `--wasm`
  (default `leanpyter.wasm`) name the output files. Do not rename the entry
  module after linking: pthread workers load it as
  `new URL("leanpyter.mjs", import.meta.url)`. Emscripten 6.0.13 writes no
  separate pthread worker script; for a version that does, add it with
  `leanpyter-pack bundle --include`.
- `-sENVIRONMENT=worker,node`: the runtime's main thread is the kernel's
  module worker, not a page; `node` lets the same module run under Node.js
  for tests.
- `--no-entry`: there is no `main`; the loader calls the exports below.
- No `-sSINGLE_FILE` and no `.data` preload files; the binary is passed in
  as `wasmBinary`.
- No Closure Compiler renaming of `Module` properties: _../web/glue.c_ reads
  `Module.leanpyterEmit`.

**Threads and memory.**

- `-pthread -fwasm-exceptions`, as the Lean package was built. The pthread
  workers are nested workers started from the entry module, so the bundle
  must be on the page's origin, and every file must be served with the
  isolation headers.
- `-sPTHREAD_POOL_SIZE=12 -sPTHREAD_POOL_SIZE_STRICT=2`: the pool must hold
  every thread that can exist at once, since a thread cannot start while the
  worker's thread is blocked in `leanpyter_web_call` unless its Web Worker
  already exists: the task manager's workers (`WORKERS`, 4, in
  _../web/glue.c_), which are never given back, the dedicated thread of a
  running cell and of a speculation, and any other task Lean starts with
  `prio := .dedicated`. With `STRICT=2` a thread that does not fit fails to
  start instead of hanging the kernel; Lean does not catch that, so the
  runtime dies (in Firefox, 8 dedicated tasks at once ran and 32 did not).
- `-sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sMALLOC=mimalloc`:
  Firefox 162 grows a shared memory to 4 GiB. _../web/glue.c_ measures the
  memory in use with emmalloc, which serves mimalloc; with another allocator
  it must be changed.
- `-sSTACK_SIZE=8MB` for the worker's thread, which boots Lean and imports.
- `-sPROXY_TO_PTHREAD=0` (the default): the runtime's main thread, where
  the exports run and the file system lives, is the kernel's worker. A file
  access from another thread is proxied to that thread, which serves it while
  it waits for the cell: in Firefox, 20 reads of an `.olean` file from a
  cell's thread took 3 ms and importing `Init` from there 0.33 s. leanpyter
  still imports on the calling thread (`Session.importFirst` in
  _../LeanpyterWeb/Api.lean_).
- `-sMAIN_MODULE=2` with the export list that the Lean package's
  _wasm_symbols.py_ writes, and its symbol table linked in: the interpreter
  finds compiled Lean code in the table and the runtime's C functions with
  `dlsym`, as in `lean.js`.

**Exports.**

- `-sEXPORTED_FUNCTIONS` includes `_leanpyter_web_boot`,
  `_leanpyter_web_call_init`, `_leanpyter_web_call`,
  `_leanpyter_web_interrupt_flag`, `_malloc`, and `_free`. The loader calls
  `_leanpyter_web_boot()` (0 on success), `_leanpyter_web_call_init(config)`
  and `_leanpyter_web_call(kind, content)` with pointers to UTF-8 C strings,
  frees each returned string with `_free`, and reads
  `_leanpyter_web_interrupt_flag()` once, after boot.
- `-sEXPORTED_RUNTIME_METHODS=FS,ENV,UTF8ToString,lengthBytesUTF8,stringToUTF8,stringToNewUTF8,HEAPU8,wasmMemory`.
  `ENV`, `lengthBytesUTF8`, and `stringToUTF8` are used by `EM_ASM` code of
  Lean's runtime (`IO.getEnv`). The loader posts `Module.wasmMemory` to the
  page, or else `Module.HEAPU8.buffer`, which must be a `SharedArrayBuffer`.
  The page stores 1 into the `Int32` at `flag >> 2`, so the flag must be
  4-byte aligned and lie in the initial memory, as a static `atomic_int`
  does; a buffer taken at boot then still covers it after the memory grows.
- `-sFORCE_FILESYSTEM=1`, with the default JavaScript file system (not
  `-sWASMFS`) and MEMFS at the search path. The loader calls
  `FS.mkdirTree(path)` and
  `FS.writeFile(path, Uint8Array, { canOwn: true })`, before Lean imports
  anything and between calls, never during one.

**Module arguments the runtime must honor**:
`-sINCOMING_MODULE_JS_API=wasmBinary,locateFile,onAbort,onExit,print,printErr,noExitRuntime`.
Since Emscripten 6.0 `wasmBinary` is not in the default list; without it the
runtime ignores the binary and fetches `leanpyter.wasm` itself, which the
bundle does not have. A list without `noExitRuntime` makes a build with
threads exit as soon as control returns to the event loop after a call.

- `wasmBinary`: an `ArrayBuffer` with the checked binary.
- `onAbort(what)`: called on `abort()`, including running out of memory.
- `onExit(code)`: called if the runtime exits. While `noExitRuntime` holds,
  as it does here, a C `exit()` instead throws `ExitStatus` out of the call,
  and a thread that crashed, for example by exhausting the JavaScript
  engine's stack, makes the worker's thread throw `"unwind"` out of it; the
  loader treats any exception from an export as the runtime's death.
- `print`, `printErr`: the runtime's stdout and stderr. The last stderr
  lines are shown when the runtime dies.
- `locateFile(path, prefix)`: resolves against the bundle directory, for
  any file the runtime still loads by URL.
- `leanpyterEmit(json)`: set by the loader and called by _../web/glue.c_
  on the worker's thread only; it is not a module argument that Emscripten
  reads, so it needs no entry in the list.

**Contents.** `leanpyter_web_call_init` must answer the same `githash` as
the `.olean` headers, which the packer copies into the manifest; the kernel
refuses a mismatch. The `.olean` files must be written by the same
WebAssembly build of Lean.

## Limitations

- When a cell is run again after a missing module, Lean counts both
  attempts, so the execution count skips a number. `%env` stays consistent
  with the counts shown.
- Completion and hover use only the packs already loaded; they do not
  download a cell's imports.
- JupyterLite itself cancels the requests queued behind a failed execution,
  so they get no reply from the kernel; the kernel's own `stop_on_error`
  handling matters only for clients that queue requests in the kernel.
- `.olean` files are held twice: in the worker's JavaScript heap (MEMFS)
  and, once imported, in the 4 GiB WebAssembly memory. Only the second
  counts against the limits of _../web/README.md_. After `import Lean`,
  Firefox's processes used 3.1 to 6.1 GiB of resident memory in all.
- Deep recursion, such as `#eval` of a function recursing 5000 times or
  `decide +kernel` over a list of 5000 elements, exhausts the JavaScript
  engine's stack of the cell's thread and kills the runtime; the kernel then
  reports `KernelDied` and needs a restart. See _../web/README.md_.
- Cached parts of older bundles stay in the Cache API until the browser
  evicts them or the user clears the site's data.
