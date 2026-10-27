import Lean.Data.Json
import Lean.Util.Path
import Leanpyter.Engine.Project
import Leanpyter.Protocol.Message

/-!
# Kernelspec

`leanpyter --write-kernelspec <dir>` writes a `kernel.json` that launches the
running executable, so installation needs no templating.  The Lean toolchain
found at that moment is recorded as `LEAN_SYSROOT`, because Jupyter starts
kernels without the mise environment that puts `lean` on `PATH`.
-/

namespace Leanpyter.Kernel

open Lean (Json toJson)

/-- The kernelspec name used by `jupyter kernelspec install`. -/
def specName : String := "leanpyter"

/-- Environment variables set for the kernel process. -/
def kernelEnv (sysroot : System.FilePath) (project? : Option System.FilePath) : Json :=
  Json.mkObj <| ("LEAN_SYSROOT", toJson sysroot.toString) ::
    project?.toList.map fun p => ("LEANPYTER_PROJECT", toJson p.toString)

/-- The name shown in Jupyter's kernel picker. -/
def displayName (project? : Option System.FilePath) : String :=
  match project?.bind (·.fileName) with
  | some name => s!"Lean 4 ({name})"
  | none => "Lean 4"

/--
The `kernel.json` contents for a kernel executable at `exe`.  With a
project, the kernel always uses that Lake project instead of looking for
one around the notebook.
-/
def kernelJson (exe sysroot : System.FilePath) (project? : Option System.FilePath := none) :
    Json := Json.mkObj [
  ("argv", toJson [exe.toString, "-f", "{connection_file}"]),
  ("env", kernelEnv sysroot project?),
  ("display_name", displayName project?),
  ("language", "lean4"),
  ("interrupt_mode", "message"),
  ("kernel_protocol_version", Protocol.protocolVersion),
  ("metadata", Json.mkObj [("debugger", false)])]

/-- Writes `kernel.json` for the running executable into `dir`. -/
def writeKernelspec (dir : System.FilePath) (project? : Option System.FilePath := none) :
    IO Unit := do
  for p in project? do
    unless ← Engine.isProjectRoot p do
      throw <| IO.userError s!"{p} is not a Lake project (it has no lakefile)"
  let project? ← project?.mapM IO.FS.realPath
  let exe ← IO.FS.realPath (← IO.appPath)
  let sysroot ← Lean.findSysroot
  IO.FS.createDirAll dir
  IO.FS.writeFile (dir / "kernel.json") ((kernelJson exe sysroot project?).pretty ++ "\n")

end Leanpyter.Kernel
