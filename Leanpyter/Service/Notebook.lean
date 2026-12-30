import Lean.Data.Json
import Leanpyter.Engine.Runner
import Leanpyter.Engine.State
import Leanpyter.Service.Spawner

/-!
# Notebook state

What a notebook's requests share, independent of how they reach the kernel.
ZeroMQ messages and in-process browser calls are both served from here.
-/

namespace Leanpyter.Service

open Lean (Json FromJson)

/-- The state shared by the requests of one notebook. -/
structure Notebook where
  /-- Lean state carried between cells. -/
  engine : IO.Ref Engine.State
  /-- Number of executions stored in history so far. -/
  executionCount : IO.Ref Nat
  /-- Cancellation token of the code currently running, if any. -/
  currentCancel : IO.Ref (Option IO.CancelToken)
  /--
  Speculation (inspection or completion) given up on while it kept running.  No
  new speculation starts until it ends, so code that ignores cancellation
  occupies at most one thread.
  -/
  abandonedSpeculation : IO.Ref (Option (Task Unit))
  /-- How cells import their modules. -/
  importer : Engine.Importer := Engine.freshImport
  /-- Runs after `%reset` dropped the environments. -/
  onReset : IO Unit := pure ()
  /-- Where cells' code runs. -/
  cellThread : Spawner := .dedicated
  /-- Where speculation runs. -/
  speculationThread : Spawner := .dedicated

/-- A notebook with no state yet. -/
def Notebook.new (engine : Engine.State := {}) (importer : Engine.Importer := Engine.freshImport)
    (onReset : IO Unit := pure ()) (cellThread speculationThread : Spawner := .dedicated) :
    IO Notebook := do
  return { engine := ← IO.mkRef engine, executionCount := ← IO.mkRef 0
           currentCancel := ← IO.mkRef none, abandonedSpeculation := ← IO.mkRef none
           importer, onReset, cellThread, speculationThread }

/-- Interrupts the running code, if any. -/
def Notebook.interrupt (n : Notebook) : IO Unit := do
  if let some tk ← n.currentCancel.get then tk.set

/-- Increments the execution counter when an execution is stored in history. -/
def Notebook.nextExecutionCount (n : Notebook) (storeHistory silent : Bool) : IO Nat := do
  if storeHistory && !silent then n.executionCount.modify (· + 1)
  n.executionCount.get

/-- Reads a field of a request's content, with a default. -/
def fieldD [FromJson α] (content : Json) (name : String) (dflt : α) : α :=
  (content.getObjValAs? α name).toOption.getD dflt

/-- `language_info` of `kernel_info_reply`. -/
def languageInfo : Json := Json.mkObj [
  ("name", "lean4"),
  ("version", Lean.versionString),
  ("mimetype", "text/x-lean4"),
  ("file_extension", ".lean"),
  ("pygments_lexer", "lean4"),
  ("codemirror_mode", "lean4")]

end Leanpyter.Service
