# leanpyter for VS Code

Runs the Lean 4 cells of Jupyter notebooks (_.ipynb_) in VS Code on the
leanpyter kernel. The extension starts the kernel itself, so neither the
Jupyter extension nor Python is needed.

## Features

- A kernel for each Lean kernelspec in the kernel picker. Each notebook
  gets its own kernel process, started in the notebook's directory, so
  the kernel finds the Lake project around it.
- Cells run one at a time; a failing or interrupted cell stops the cells
  queued behind it. The kernelspec and language are saved in the
  notebook, and a notebook saved with a kernelspec selects it again.
- Errors, warnings, and messages are marked in the cells and listed in
  the Problems view until the cell is edited.
- Completion and hover come from the kernel, also in cells that have
  not run yet.
- The “Lean Goals” view in the Explorer shows the tactic goals at the
  cursor.
- Lean syntax highlighting, also without the Lean 4 extension.

## Requirements

- macOS or Linux.
- A leanpyter kernelspec, installed with `mise run install-kernel` in
  the leanpyter repository.

## Commands

- “Leanpyter: Restart Kernel”, also in the notebook toolbar.
- “Leanpyter: Interrupt Kernel”.
- “Leanpyter: Continue from a Stored Environment...” lists the
  environments that `%env` would list, with the cells that left them,
  and continues from the chosen one.
- “Leanpyter: Refresh Kernelspecs” looks for kernelspecs again. Opening
  a notebook does so too.

## Settings

- `leanpyter.kernelspec`: the directory of the one kernelspec to use.
  When empty, every kernelspec with language `lean4` in the Jupyter data
  directories is used: `JUPYTER_PATH`, the user's data directory (as
  `jupyter --data-dir` prints it), _/usr/local/share/jupyter_, and
  _/usr/share/jupyter_.
- `leanpyter.goalView.enabled`: whether the “Lean Goals” view is shown.

## Development

Tasks are defined in the repository's _mise.toml_:

- `mise run vscode:build` bundles the extension into _dist/_.
- `mise run vscode:lint` type-checks the sources.
- `mise run vscode:test` runs the unit tests with `node --test` and the
  integration tests in a downloaded VS Code.
- `mise run vscode:package` packages the extension as a _.vsix_, and
  `mise run vscode:test:package` runs the integration tests against it,
  installed in a fresh profile.

The repository's _.vscode/launch.json_ starts an Extension Development
Host with F5.

## Third-party files

_lean4/_ holds the TextMate grammar and language configuration of the
[Lean 4 extension] (vscode-lean4 0.0.240), unmodified, under the Apache
License 2.0 in _lean4/LICENSE.txt_.

[Lean 4 extension]: https://github.com/leanprover/vscode-lean4
