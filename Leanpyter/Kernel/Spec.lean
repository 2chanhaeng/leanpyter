import Lean.Data.Json
import Lean.Util.Path
import Leanpyter.Engine.Project
import Leanpyter.Protocol.Message

/-!
# Kernelspec

`leanpyter --write-kernelspec <dir>` copies the running executable into
`dir` and writes a `kernel.json` that launches the copy, so installation
needs no templating and the kernel keeps working after the build directory
is cleaned or moved.  The Lean toolchain found at that moment is recorded as
`LEAN_SYSROOT`, because Jupyter starts kernels without the mise environment
that puts `lean` on `PATH`.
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

/-- The name of the executable copied into a kernelspec directory. -/
def exeName : String := "leanpyter"

/-- Permissions of the copied executable: `rwxr-xr-x`. -/
def exeRights : IO.FileRight :=
  { user := { read := true, write := true, execution := true }
    group := { read := true, execution := true }
    other := { read := true, execution := true } }

/--
Copies the running executable to `dest`.  The copy is written next to it
and renamed over it, so a kernel still running the old copy is unaffected.
-/
def copySelf (dest : System.FilePath) : IO Unit := do
  let tmp := dest.withExtension "tmp"
  IO.FS.writeBinFile tmp (← IO.FS.readBinFile (← IO.appPath))
  IO.setAccessRights tmp exeRights
  IO.FS.rename tmp dest

/-- Writes a kernelspec into `dir`: a copy of the running executable and `kernel.json`. -/
def writeKernelspec (dir : System.FilePath) (project? : Option System.FilePath := none) :
    IO Unit := do
  for p in project? do
    unless ← Engine.isProjectRoot p do
      throw <| IO.userError s!"{p} is not a Lake project (it has no lakefile)"
  let project? ← project?.mapM IO.FS.realPath
  let sysroot ← Lean.findSysroot
  IO.FS.createDirAll dir
  let exe := (← IO.FS.realPath dir) / exeName
  copySelf exe
  IO.FS.writeFile (dir / "kernel.json") ((kernelJson exe sysroot project?).pretty ++ "\n")

end Leanpyter.Kernel
