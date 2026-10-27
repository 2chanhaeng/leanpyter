import Lake
open Lake DSL

package leanpyter where
  version := v!"0.1.0"
  description := "A Jupyter kernel for Lean 4, written in Lean 4"
  license := "MIT"

lean_lib Leanpyter

@[default_target]
lean_exe leanpyter where
  root := `Main
  supportInterpreter := true

lean_lib Tests where
  globs := #[.submodules `Tests]

@[test_driver]
lean_exe tests where
  root := `Tests.Main
