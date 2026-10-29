# leanpyter for VS Code

Runs Lean 4 cells of Jupyter notebooks (_.ipynb_) in VS Code on the
leanpyter kernel, without the Jupyter extension.

## Development

Tasks are defined in the repository's _mise.toml_:

- `mise run vscode:build` bundles the extension into _dist/_.
- `mise run vscode:lint` type-checks the sources.
- `mise run vscode:test` runs the integration tests in a downloaded VS
  Code.

The repository's _.vscode/launch.json_ starts an Extension Development
Host with F5.

## Third-party files

_lean4/_ holds the TextMate grammar and language configuration of the
[Lean 4 extension] (vscode-lean4 0.0.240), unmodified, under the Apache
License 2.0 in _lean4/LICENSE.txt_. They give Lean cells syntax
highlighting when the Lean 4 extension is not installed.

[Lean 4 extension]: https://github.com/leanprover/vscode-lean4
