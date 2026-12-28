# leanpyter

leanpyter is a [Jupyter] kernel for [Lean 4], written in Lean 4. A single
executable speaks the Jupyter messaging protocol over ZeroMQ and elaborates
notebook cells in-process, so there is no Python wrapper and no separate
REPL process.

- Cells are elaborated one after another; definitions, `open`s, namespaces,
  and `set_option`s carry over to later cells.
- `#eval`, `#check`, and other information messages appear as output,
  warnings on stderr, and errors as Jupyter errors with `line:column`
  positions relative to the cell.
- Modules of the surrounding [Lake] project, such as [Mathlib], can be
  imported.
- Tab completion, Shift+Tab hover with tactic goals, console multi-line
  input, and interrupts are supported.

[Jupyter]: https://jupyter.org/
[Lean 4]: https://lean-lang.org/
[Lake]: https://lean-lang.org/doc/reference/latest/Build-Tools-and-Distribution/Lake/
[Mathlib]: https://github.com/leanprover-community/mathlib4

## Requirements

- macOS or Linux. Windows is not supported.
- [mise], which installs every other tool the project uses (elan, Python,
  uv, linters, and the formatter) at the versions pinned in _mise.toml_.
- libzmq from the system package manager:
  - macOS: `brew install zeromq`
  - Debian/Ubuntu: `sudo apt-get install libzmq3-dev`

[mise]: https://mise.jdx.dev/

## Installation

```sh
mise install            # elan, Python, uv, linters, oxfmt
mise run setup          # Lean toolchain and Python dependencies
mise run install-kernel # build and register the "leanpyter" kernelspec
mise run notebook       # start JupyterLab
```

Then choose the “Lean 4” kernel in JupyterLab.

`install-kernel` copies the kernel executable into the kernelspec
directory under `jupyter --data-dir`, so the installed kernel keeps working
after `mise run clean` or moving the checkout. Run it again after
updating leanpyter, and remove the kernel with
`jupyter kernelspec uninstall leanpyter`.

The kernel is built with the Lean version in _lean-toolchain_. The kernel
records that toolchain in its kernelspec, so Jupyter can start it without
the mise environment; the toolchain must stay installed in elan.

If libzmq lives somewhere unusual, set `LEANPYTER_ZMQ_PREFIX`, or
`LEANPYTER_ZMQ_INCLUDE_DIR` and `LEANPYTER_ZMQ_LIB_DIR`, in
_mise.local.toml_ and rebuild with `mise exec -- lake -R build`.

## Using VS Code

VS Code runs notebook cells only through an extension that provides
kernels. Two extensions can run leanpyter.

### The leanpyter extension

_vscode/_ holds an extension that starts the kernel itself, without the
Jupyter extension, Python, or the `jupyter` command. Besides running
cells, it marks errors and warnings in the cells, completes names, shows
the kernel's hover, and shows the tactic goals at the cursor in the “Lean
Goals” view of the Explorer. It also highlights Lean syntax.

```sh
mise run install-kernel
mise run vscode:package
code --install-extension vscode/leanpyter-0.1.0.vsix
```

Then open an _.ipynb_ file, choose “Select Kernel”, and pick “Lean 4”
from leanpyter. The extension offers every kernelspec with language
`lean4` in the Jupyter data directories, or only the one that the setting
`leanpyter.kernelspec` names. _vscode/README.md_ lists its commands and
settings.

### The Jupyter extension

The [Jupyter extension] finds the kernelspec that `install-kernel` writes
and starts it directly, without Python or the `jupyter` command:

1. Install the Jupyter extension (`ms-toolsai.jupyter`) and, for syntax
   highlighting, the [Lean 4 extension] (`leanprover.lean4`). Without the
   latter, cells are plain text.
2. Run `mise run install-kernel`.
3. Open an _.ipynb_ file, choose “Select Kernel”, then “Jupyter
   Kernel...”, then “Lean 4”.

The Jupyter extension asks kernels other than Python's for completions
only when the setting `jupyter.enableKernelCompletions` is `true`. It does
not show the kernel's hover with tactic goals, and the Lean 4 extension's
infoview and diagnostics do not apply to notebook cells.

[Jupyter extension]: https://marketplace.visualstudio.com/items?itemName=ms-toolsai.jupyter
[Lean 4 extension]: https://marketplace.visualstudio.com/items?itemName=leanprover.lean4

## Using Lake projects and Mathlib

At startup the kernel looks for a Lake project in the notebook's directory
and its parents. It adds the project's modules (including dependencies
such as Mathlib) to the search path, so `import Mathlib` works in a
notebook inside a Mathlib project.

_.olean_ files can only be read by the Lean build that wrote them. The
project's _lean-toolchain_ must therefore name the same version as
leanpyter's, and its _.olean_ files must have been built by it. Otherwise
the kernel ignores the project and says so on the first execution. Build the
project (`lake exe cache get` and `lake build`) before importing it.

To bind a kernelspec to one project regardless of where notebooks live:

```sh
mise run install-kernel --name lean-mathlib --project ~/src/my-mathlib-project
```

## Running in the browser

_jupyterlite/_ is a [JupyterLite] kernel that runs leanpyter compiled to
WebAssembly in a Web Worker, so a static site can run Lean notebooks without
a server. Lean's WebAssembly build comes from this project's build of Lean
v4.37.1 for wasm32; Docker links leanpyter against it:

```sh
mise run web:build   # .lake/build/wasm/bundle
mise run web:serve   # a site with the example notebooks at http://localhost:8000/lab/index.html
mise run web:e2e     # real Lean cells in headless Firefox
```

`web:serve` first builds the bundle if there is none, and the site
(`mise run web:site`) if it is missing or out of date, then serves the site
until Ctrl+C.
_jupyterlite/README.md_ explains how to assemble and serve a site, and
_web/README.md_ the build and its limits. `import Lean` downloads about
610 MiB once and takes about 2.2 GiB of the 4 GiB of WebAssembly memory.
The bundle holds only `Init`, `Std`, and `Lean`; `web/libs.sh` compiles the
libraries of a Lake project for the browser, to be packed beside them
(_web/README.md_). Mathlib has not been tried, and deep recursion ends the
session. Only headless Firefox has
been tested.

[JupyterLite]: https://jupyterlite.readthedocs.io/

## Notebook behavior

- The first cell, and every cell that starts with `import`, starts a fresh
  environment with those imports. Other cells continue from the
  environment of the previous execution, even if it had errors.

- A cell whose first line starts with `%` runs a magic command first:
  - `%env` lists the stored environments by execution count.
  - `%env <n>` continues from the environment left by execution `<n>`.
  - `%reset` drops the environment and the stored ones.

  Up to 32 environments are stored, one per execution kept in history.
  A cell holding only a magic leaves no environment of its own.

- `user_expressions` of an execute request are evaluated with `#eval` on
  the environment a successful cell leaves, without changing it.

- A failing or interrupted cell aborts the cells already queued behind
  it, as in IPython, unless the frontend sends `stop_on_error: false`.

- Replies carry extra data for editors that use it; other frontends
  ignore it:
  - Execute replies list the cell's messages with their positions in
    `metadata.leanpyter.diagnostics`. Lines and columns start at 0, and
    columns count code points.
  - Inspection replies in a tactic proof add the goals, split into
    hypotheses and target, as `application/vnd.leanpyter.goals+json`.
  - Completion replies give each match's kind and, for the first 50,
    its type in `metadata.leanpyter.items`.

- Interrupting a cell stops the elaborator, tactics such as `decide`, and
  the kernel checker. Compiled `#eval` code, such as a non-terminating
  `partial def`, cannot be interrupted. After three seconds the kernel
  says so, and restarting the kernel stops it.

- Completion and hover elaborate the cell speculatively. An executed cell
  is elaborated on the state its commands last started from, after its
  imports; other cells on the current state. `#eval e` is elaborated like
  `#check e` and `run_cmd`, `run_elab`, `run_meta`, and `run_tac` do
  nothing, also when nested in `… in` or produced by macros.
  User-defined elaborators still run, as in the editor. The kernel gives
  up on speculation after three seconds or on an interrupt and answers
  with no result; code that ignores cancellation keeps running in the
  background until it finishes or the kernel restarts, and completion
  and hover answer with no result until then.

## Limitations

- A cell stuck in uninterruptible code keeps the shell channel busy:
  new executions and reconnecting frontends wait until the kernel is
  restarted. Control requests (interrupt, shutdown, restart) still work.
- Imports cannot be interrupted; an interrupted cell stops after its
  imports finish.
- Very deep recursion in `#eval` overflows the stack and terminates the
  kernel process, as it does in `lean` itself.
- Output written to stderr by `#eval` arrives on stdout, because Lean
  reports it as an information message.
- A kernel exits when the process that started it dies. Jupyter also
  passes its own pid in `JPY_PARENT_PID`; a kernel started without it
  whose launcher dies before the kernel executable is loaded keeps
  running.
- Lake projects are found from the kernel's physical working directory,
  so a notebook directory reached through a symbolic link into another
  tree does not see the project around the link.

## Development

All tools run through mise; tasks are defined in _mise.toml_:

| Task                           | Purpose                                                                     |
| ------------------------------ | --------------------------------------------------------------------------- |
| `mise run build`               | Build the kernel executable                                                 |
| `mise run test`                | Lean unit tests                                                             |
| `mise run test:protocol`       | Protocol tests with pytest and [jupyter\_kernel\_test][jupyter_kernel_test] |
| `mise run test:mathlib <dir>`  | Import Mathlib from a built Mathlib project                                 |
| `mise run web:check`           | Compile the browser entry points                                            |
| `mise run web:build`           | Link the WebAssembly kernel in Docker and pack the JupyterLite bundle       |
| `mise run web:site`            | Build a JupyterLite site with the bundle and the example notebooks          |
| `mise run web:serve`           | Serve that site on localhost, building it first if it is out of date        |
| `mise run web:e2e`             | Real Lean cells through JupyterLite in headless Firefox                     |
| `mise run vscode:build`        | Bundle the VS Code extension                                                |
| `mise run vscode:lint`         | Type-check the VS Code extension                                            |
| `mise run vscode:test`         | Extension unit tests and integration tests in VS Code                       |
| `mise run vscode:package`      | Package the extension as _vscode/leanpyter-<version>.vsix_                  |
| `mise run vscode:test:package` | Integration tests against the installed _.vsix_                             |
| `mise run jupyterlite:lint`    | Type-check the JupyterLite kernel                                           |
| `mise run jupyterlite:test`    | JupyterLite kernel tests on a mock of the WebAssembly module                |
| `mise run jupyterlite:build`   | Build the JupyterLite labextension and the `leanpyter-pack` bundler         |
| `mise run lint`                | Check the GitHub Actions workflows, shell scripts, and formatting           |
| `mise run fmt`                 | Format Markdown, TOML, YAML, JSON, and TypeScript with oxfmt                |
| `mise run clean`               | Remove build outputs and the virtualenv                                     |

Source layout:

- _ffi/_: C shims for libzmq and `getppid`.
- _Leanpyter/Zmq.lean_: ZeroMQ bindings.
- _Leanpyter/Crypto/_: SHA-256 and HMAC-SHA256 for message signatures.
- _Leanpyter/Protocol/_: connection files and wire messages.
- _Leanpyter/Kernel/_: sockets, threads, and request handlers.
- _Leanpyter/Service/_: request handling independent of the transport.
- _Leanpyter/Engine/_: cell elaboration, Lake projects, magics, output,
  completion, and inspection.
- _LeanpyterWeb/_, _web/_: entry points for a WebAssembly build, used by the
  JupyterLite kernel, the Docker-based link step, and the site build; see
  _web/README.md_.
- _Tests/_: Lean unit tests; _Tests/protocol/_: pytest suites.
- _vscode/_: the VS Code extension, in TypeScript.
- _jupyterlite/_: a JupyterLite kernel that runs the WebAssembly build in a
  Web Worker, in TypeScript; see _jupyterlite/README.md_.

[jupyter_kernel_test]: https://github.com/jupyter/jupyter_kernel_test

## License

leanpyter is distributed under the [MIT License](LICENSE).
