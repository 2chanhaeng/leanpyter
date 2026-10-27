import Leanpyter

open Leanpyter

/-- Command-line usage. -/
def usage : String :=
  s!"leanpyter {version}\nusage: leanpyter [-f] <connection_file>\n" ++
  "       leanpyter --write-kernelspec <dir> [--project <lake-project>]\n" ++
  "       leanpyter --version"

def main (args : List String) : IO UInt32 := do
  match args with
  | ["--version"] => IO.println version; return 0
  | ["--write-kernelspec", dir] => Kernel.writeKernelspec dir; return 0
  | ["--write-kernelspec", dir, "--project", project] =>
    Kernel.writeKernelspec dir (some project); return 0
  | ["-f", file] | [file] =>
    -- Exit explicitly: returning from `main` would wait for every task,
    -- including a cell stuck in uninterruptible compiled code.
    try
      Kernel.run file
      IO.Process.exit 0
    catch e =>
      Kernel.log s!"fatal: {e}"
      IO.Process.exit 1
  | _ => IO.eprintln usage; return 2
