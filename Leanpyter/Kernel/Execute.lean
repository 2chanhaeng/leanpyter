import Leanpyter.Engine.Magic
import Leanpyter.Engine.Output
import Leanpyter.Engine.Runner
import Leanpyter.Kernel.Handlers

/-!
# Code execution

Handles `execute_request`: runs magics, elaborates the cell on top of the
current environment, streams outputs to IOPub after each command, and
reports errors in the reply.
-/

namespace Leanpyter.Kernel

open Lean (Json toJson)
open Leanpyter.Engine Leanpyter.Protocol

/-- Error name reported for Lean errors. -/
def leanErrorName : String := "LeanError"

/-- Error name reported when a cell is interrupted. -/
def interruptedName : String := "Interrupted"

/-- Error text reported when a cell is interrupted. -/
def interruptedText : String := "execution was interrupted"

/-- Publishes stream outputs; errors are reported once at the end. -/
def publishOutputs (k : Context) (parent : Message) (outputs : Array Output) : IO Unit :=
  for o in coalesce outputs do
    match o with
    | .stdout text => k.publish parent "stream" (Json.mkObj [("name", "stdout"), ("text", text)])
    | .stderr text => k.publish parent "stream" (Json.mkObj [("name", "stderr"), ("text", text)])
    | .error _ => pure ()

/-- The error lines among outputs. -/
def errorLines (outputs : Array Output) : Array String :=
  outputs.filterMap fun | .error line => some line | _ => none

/-- Content fields describing an error, shared by IOPub and the reply. -/
def errorFields (ename evalue : String) (traceback : Array String) : List (String × Json) :=
  [("ename", ename), ("evalue", evalue), ("traceback", toJson traceback)]

/-- Builds the execute reply, publishing an `error` output when needed. -/
def finishExecution (k : Context) (msg : Message) (silent : Bool) (count : Nat)
    (failure : Option (String × String × Array String)) : IO (Option Reply) := do
  let countField := ("execution_count", toJson count)
  match failure with
  | none =>
    return okReply "execute_reply" [countField, ("payload", Json.arr #[]),
      ("user_expressions", Json.mkObj [])]
  | some (ename, evalue, traceback) =>
    let fields := errorFields ename evalue traceback
    unless silent do k.publish msg "error" (Json.mkObj fields)
    return some { msgType := "execute_reply"
                  content := Json.mkObj (("status", "error") :: countField :: fields) }

/-- Describes the stored environments for `%env`. -/
def describeEnvs (s : Engine.State) : String :=
  if s.snapshots.isEmpty then "no stored environments\n"
  else
    let counts := s.snapshots.map (toString ·.executionCount)
    s!"stored environments after executions: {", ".intercalate counts.toList}\n"

/-- Applies a magic command to the engine state, returning its output. -/
def applyMagic (k : Context) : Magic → IO (Except String String)
  | .listEnvs => return .ok (describeEnvs (← k.engine.get))
  | .reset => do
    k.engine.modify (·.reset)
    return .ok "environment reset\n"
  | .restoreEnv n => do
    match (← k.engine.get).snapshot? n with
    | none => return .error s!"no environment stored for execution {n}"
    | some st =>
      k.engine.modify fun s => { s with current := some st }
      return .ok s!"continuing from the environment of execution {n}\n"

/-- How often the shell thread checks on a running cell, in milliseconds. -/
def cellPollMs : UInt32 := 20

/-- How long a cell may ignore an interrupt before the user is told. -/
def interruptGraceMs : Nat := 3000

/-- Shown when a cell keeps running after an interrupt. -/
def unresponsiveNotice : String :=
  "leanpyter: the running code does not respond to the interrupt. Imports " ++
  "finish before the cell stops; compiled `#eval` code (e.g. a non-terminating " ++
  "`partial def`) cannot be interrupted at all, so restart the kernel to stop it.\n"

/-- How long a shutdown waits for a cancelled cell before abandoning it. -/
def shutdownGraceMs : Nat := 1000

/-- Waits until a task finishes or `timeoutMs` passes. -/
partial def waitFor (task : Task α) (timeoutMs : Nat) (start : Nat) : IO Unit := do
  if (← IO.hasFinished task) || (← IO.monoMsNow) - start ≥ timeoutMs then return
  IO.sleep cellPollMs
  waitFor task timeoutMs start

/--
Waits for a cell running on another thread.  While waiting, the shell
thread warns once if an interrupt is ignored, and gives up when the kernel
shuts down: an uninterruptible cell must not keep the process alive.
-/
partial def awaitCell (k : Context) (msg : Message) (silent : Bool) (tk : IO.CancelToken)
    (task : Task (Except IO.Error CellResult)) (interruptedAt : Option Nat := none)
    (warned : Bool := false) : IO CellResult := do
  if ← IO.hasFinished task then
    return ← IO.ofExcept task.get
  if ← k.shuttingDown then
    tk.set
    waitFor task shutdownGraceMs (← IO.monoMsNow)
    throw <| IO.userError "the kernel is shutting down"
  IO.sleep cellPollMs
  let now ← IO.monoMsNow
  let interruptedAt ← match interruptedAt with
    | some t => pure (some t)
    | none => do pure (if ← tk.isSet then some now else none)
  let overdue := interruptedAt.any (now - · ≥ interruptGraceMs)
  if overdue && !warned && !silent then publishOutputs k msg #[.stderr unresponsiveNotice]
  awaitCell k msg silent tk task interruptedAt (warned || overdue)

/--
Elaborates Lean code on a dedicated thread with a fresh cancellation token
registered for `interrupt_request`.  Returns the error to report, if any.
-/
def runCode (k : Context) (msg : Message) (silent : Bool) (snapshot? : Option Nat)
    (code : String) :
    IO (Option (String × String × Array String)) := do
  let tk ← IO.CancelToken.new
  k.currentCancel.set (some tk)
  let engine ← k.engine.get
  let publish (r : CommandResult) : IO Unit := do
    unless silent do publishOutputs k msg (← r.messages.mapM renderMessage)
  let task ← IO.asTask (prio := .dedicated) <|
    runCell code engine.current engine.options (cancelTk? := some tk) (onCommand := publish)
  let result ← try awaitCell k msg silent tk task finally k.currentCancel.set none
  k.engine.modify fun s => (s.commit snapshot? result.state).recordInput code result.base
  let errors := errorLines (← result.messages.mapM renderMessage)
  if result.cancelled then
    return some (interruptedName, interruptedText, errors.push interruptedText)
  return errors[0]?.map fun first => (leanErrorName, first, errors)

/-- The reply to an execute request aborted after an earlier failure. -/
def abortedReply : Reply :=
  { msgType := "execute_reply", content := Json.mkObj [("status", "aborted")] }

/--
Answers `execute_request`.  A failed execution with `stop_on_error` (the
default) aborts the execute requests already queued behind it.
-/
def execute : Handler := fun k msg => do
  if ← k.abortQueued.get then return some abortedReply
  let code := contentD msg "code" ""
  let silent := contentD msg "silent" false
  let count ← nextExecutionCount k msg
  let snapshot? := if contentD msg "store_history" true && !silent then some count else none
  unless silent do
    k.publish msg "execute_input" (Json.mkObj [("code", code), ("execution_count", count)])
    publishOutputs k msg ((← k.notices.modifyGet (·, #[])).map .stderr)
  let failure ← match Magic.split code with
    | none => runCode k msg silent snapshot? code
    | some (.error e, _) => pure (some (leanErrorName, e, #[e]))
    | some (.ok magic, rest) => do
      match ← applyMagic k magic with
      | .error e => pure (some (leanErrorName, e, #[e]))
      | .ok text =>
        unless silent do publishOutputs k msg #[.stdout text]
        if rest.trimAscii.isEmpty then pure none else runCode k msg silent snapshot? rest
  if failure.isSome && !silent && contentD msg "stop_on_error" true then k.abortQueued.set true
  finishExecution k msg silent count failure

end Leanpyter.Kernel
