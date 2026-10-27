import Lean.Data.Json
import Leanpyter.Protocol.Message

/-!
# Kernelspec

`leanpyter --write-kernelspec <dir>` writes a `kernel.json` that launches the
running executable, so installation needs no templating.
-/

namespace Leanpyter.Kernel

open Lean (Json toJson)

/-- The kernelspec name used by `jupyter kernelspec install`. -/
def specName : String := "leanpyter"

/-- The `kernel.json` contents for a kernel executable at `exe`. -/
def kernelJson (exe : System.FilePath) : Json := Json.mkObj [
  ("argv", toJson [exe.toString, "-f", "{connection_file}"]),
  ("display_name", "Lean 4"),
  ("language", "lean4"),
  ("interrupt_mode", "message"),
  ("kernel_protocol_version", Protocol.protocolVersion),
  ("metadata", Json.mkObj [("debugger", false)])]

/-- Writes `kernel.json` for the running executable into `dir`. -/
def writeKernelspec (dir : System.FilePath) : IO Unit := do
  IO.FS.createDirAll dir
  let exe ← IO.FS.realPath (← IO.appPath)
  IO.FS.writeFile (dir / "kernel.json") ((kernelJson exe).pretty ++ "\n")

end Leanpyter.Kernel
