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

/--
The `user_expressions` of a request: names and the Lean terms to evaluate,
or an error for a value that is not a string.
-/
def userExpressions (msg : Message) : Array (String × Except String String) :=
  match (msg.content.getObjValD "user_expressions").getObj? with
  | .ok fields => fields.foldl (init := #[]) fun acc name expr =>
    acc.push (name, expr.getStr?.mapError fun _ => "a user expression must be a string")
  | .error _ => #[]

/-- An error result of a user expression. -/
def userExpressionError (ename evalue : String) (traceback : Array String) : Json :=
  Json.mkObj (("status", "error") :: errorFields ename evalue traceback)

/--
The result of one user expression, as the messaging spec describes: its
`#eval` output as `text/plain`, or its errors.
-/
def userExpressionResult (outputs : Array Output) : Json :=
  match (errorLines outputs).toList with
  | [] =>
    let text := String.join (outputs.filterMap fun | .stdout t => some t | _ => none).toList
    Json.mkObj [("status", "ok"), ("data", Json.mkObj [("text/plain", text.trimAsciiEnd.copy)]),
      ("metadata", Json.mkObj [])]
  | errors@(first :: _) => userExpressionError leanErrorName first errors.toArray

/-- The code a user expression is evaluated as. -/
def userExpressionPrefix : String := "#eval "

/-- Moves positions on the first line back over `userExpressionPrefix`. -/
def withoutPrefixColumns (m : Lean.Message) : Lean.Message :=
  if m.pos.line == 1 then
    { m with pos := { m.pos with column := m.pos.column - userExpressionPrefix.length } }
  else m

/--
Evaluates user expressions with `#eval` on the state a cell left, without
keeping anything from them.  Expressions stopped by an interrupt report an
`Interrupted` error.
-/
def evalUserExpressions (exprs : Array (String × Except String String))
    (st : Lean.Elab.Command.State) (opts : Lean.Options) (tk : IO.CancelToken) : IO Json := do
  let results ← exprs.mapM fun
    | (name, .error e) => pure (name, userExpressionError leanErrorName e #[e])
    | (name, .ok term) => do
      let interrupted := userExpressionError interruptedName interruptedText #[interruptedText]
      if ← tk.isSet then return (name, interrupted)
      let r ← runCell (userExpressionPrefix ++ term) (some st) opts (cancelTk? := some tk)
      if r.cancelled then return (name, interrupted)
      let outputs ← r.messages.mapM (renderMessage ∘ withoutPrefixColumns)
      return (name, userExpressionResult outputs)
  return Json.mkObj results.toList

/-- What running a request's code produced for its reply. -/
structure CodeOutcome where
  /-- The error to report: its name, value, and traceback. -/
  failure : Option (String × String × Array String) := none
  userResults : Json := Json.mkObj []
  /-- The code's messages as diagnostics. -/
  diagnostics : Array Json := #[]

/--
Builds the execute reply, publishing an `error` output when needed.  The
diagnostics go into the reply's metadata.
-/
def finishExecution (k : Context) (msg : Message) (silent : Bool) (count : Nat)
    (outcome : CodeOutcome) : IO (Option Reply) := do
  let countField := ("execution_count", toJson count)
  let metadata := diagnosticsMetadata outcome.diagnostics
  match outcome.failure with
  | none =>
    return some { msgType := "execute_reply", metadata
                  content := Json.mkObj [("status", "ok"), countField, ("payload", Json.arr #[]),
                    ("user_expressions", outcome.userResults)] }
  | some (ename, evalue, traceback) =>
    let fields := errorFields ename evalue traceback
    unless silent do k.publish msg "error" (Json.mkObj fields)
    return some { msgType := "execute_reply", metadata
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
    (task : Task (Except IO.Error α)) (interruptedAt : Option Nat := none)
    (warned : Bool := false) : IO α := do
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
registered for `interrupt_request`, then evaluates the request's user
expressions if the code succeeded.  Returns the error to report, if any,
the user expression results, and the code's diagnostics.
-/
def runCode (k : Context) (msg : Message) (silent : Bool) (snapshot? : Option Nat)
    (code : String) : IO CodeOutcome := do
  let tk ← IO.CancelToken.new
  k.currentCancel.set (some tk)
  let engine ← k.engine.get
  let publish (r : CommandResult) : IO Unit := do
    unless silent do publishOutputs k msg (← r.messages.mapM renderMessage)
  let exprs := userExpressions msg
  let task ← IO.asTask (prio := .dedicated) do
    let r ← runCell code engine.current engine.options (cancelTk? := some tk) (onCommand := publish)
    let ok := !r.cancelled && !r.messages.any (·.severity == .error)
    let userResults ← if ok && !exprs.isEmpty then
        evalUserExpressions exprs r.state (baseOptions engine.options) tk
      else pure (Json.mkObj [])
    return (r, userResults)
  let (result, userResults) ← try awaitCell k msg silent tk task finally k.currentCancel.set none
  k.engine.modify fun s => (s.commit snapshot? result.state).recordInput code result.base
  let errors := errorLines (← result.messages.mapM renderMessage)
  let diagnostics ← result.messages.mapM diagnostic
  let failure := if result.cancelled then
      some (interruptedName, interruptedText, errors.push interruptedText)
    else errors[0]?.map fun first => (leanErrorName, first, errors)
  return { failure, userResults, diagnostics }

/-- The reply to an execute request aborted after an earlier failure. -/
def abortedReply : Reply :=
  { msgType := "execute_reply", content := Json.mkObj [("status", "aborted")] }

/--
Evaluates a request's user expressions on the current state, on a dedicated
thread like a cell, for a cell that holds only a magic.
-/
def runUserExpressions (k : Context) (msg : Message) (silent : Bool) : IO Json := do
  let exprs := userExpressions msg
  if exprs.isEmpty then return Json.mkObj []
  let tk ← IO.CancelToken.new
  k.currentCancel.set (some tk)
  let engine ← k.engine.get
  let opts := baseOptions engine.options
  let task ← IO.asTask (prio := .dedicated) do
    let st ← match engine.current with
      | some st => pure st
      | none => initOnlyState opts
    evalUserExpressions exprs st opts tk
  try awaitCell k msg silent tk task finally k.currentCancel.set none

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
  let outcome : CodeOutcome ← match Magic.split code with
    | none => runCode k msg silent snapshot? code
    | some (.error e, _) => pure { failure := some (leanErrorName, e, #[e]) }
    | some (.ok magic, rest) => do
      match ← applyMagic k magic with
      | .error e => pure { failure := some (leanErrorName, e, #[e]) }
      | .ok text =>
        unless silent do publishOutputs k msg #[.stdout text]
        if rest.trimAscii.isEmpty then pure { userResults := ← runUserExpressions k msg silent }
        else runCode k msg silent snapshot? rest
  if outcome.failure.isSome && !silent && contentD msg "stop_on_error" true then
    k.abortQueued.set true
  finishExecution k msg silent count outcome

end Leanpyter.Kernel
