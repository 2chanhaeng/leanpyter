# Browser build

`LeanpyterWeb` and _glue.c_ are the kernel without ZeroMQ, for a WebAssembly
build of Lean running in a Web Worker. No frontend uses them yet, and no
WebAssembly build of the Lean version in _lean-toolchain_ exists, because
upstream Lean stopped publishing one after v4.15.0. `mise run web:check` only
compiles the Lean side natively, and `mise run test` tests it natively.

The C files generated from these modules must come from the same Lean commit as
the runtime they are linked with. Lean records in compiled libraries which
parameters a function borrows, so C from another commit can link cleanly and
still corrupt memory when it runs.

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
`metadata`, and `memory` answers with `heapUsedBytes` and `cachedImports`. A
request that cannot be served answers `{"kernelError": ...}`.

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
the native kernel, imports and compiled code do not stop.

## Memory

Each distinct import list reads its modules into memory, and that memory is not
given back. `import Lean` takes about 430 MiB. The address space ends at 4 GiB,
where the runtime exits and all state is lost, so:

- Cells importing the same modules with the same options share one environment.
- A cell that needs a new import is refused with the error name `MemoryLimit` when
  less than `importReserveBytes` would be left of `memoryLimitBytes`. Other cells
  keep working.
- A `stderr` notice appears once allocated memory passes `memoryWarnBytes`.

Other allocations can still exhaust memory. `Module.onExit` and `Module.onAbort`
tell the frontend that the kernel died.

## Known problems

These come from Lean and cannot be fixed here:

- With the Lean runtime of v4.35.0 and earlier, `String.ofList s.toList`, and any
  list ending in the tail of a `String.toList` result, exits the runtime, and cells
  can trigger this. Lean's [#15530] fixes it from v4.36.0.
- A panic such as an integer overflow in the runtime exits it too.
- Browser builds ship only the public part of each module, so proofs and private
  definitions are missing and some library functions cannot run in `#eval`.
- Tactics that start another program, such as `bv_decide`, fail with an error.

## Missing modules

An import of a module whose files are not in the virtual file system fails with
`metadata.leanpyter.missingModule`, holding the module or the first component of
its name. The frontend can fetch the files and run the cell again.

[#15530]: https://github.com/leanprover/lean4/issues/15530
