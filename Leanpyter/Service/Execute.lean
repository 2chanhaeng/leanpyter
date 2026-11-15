import Leanpyter.Engine.Magic
import Leanpyter.Engine.Output
import Leanpyter.Engine.Runner
import Leanpyter.Service.Notebook

/-!
# Code execution

Runs magics, elaborates a cell on top of the current environment, streams its
outputs after each command, and describes the result, for any frontend.
-/

namespace Leanpyter.Service

open Lean (Json toJson)
open Leanpyter.Engine

/-- Error name reported for Lean errors. -/
def leanErrorName : String := "LeanError"

/-- Error name reported when a cell is interrupted. -/
def interruptedName : String := "Interrupted"

/-- Error text reported when a cell is interrupted. -/
def interruptedText : String := "execution was interrupted"

/-- What execution needs from the frontend that requested it. -/
structure Frontend where
  /-- Publishes text on a stream: `stdout` or `stderr`. -/
  stream : String → String → IO Unit
  /-- Whether to stop waiting for the running code, e.g. at shutdown. -/
  shouldAbandon : IO Bool := pure false
  /-- Runs while waiting for code on another thread, which holds this token. -/
  onPoll : IO.CancelToken → IO Unit := fun _ => pure ()

/-- Publishes stream outputs; errors are reported once at the end. -/
def Frontend.publish (f : Frontend) (outputs : Array Output) : IO Unit :=
  for o in coalesce outputs do
    match o with
    | .stdout text => f.stream "stdout" text
    | .stderr text => f.stream "stderr" text
    | .error _ => pure ()

/-- The error lines among outputs. -/
def errorLines (outputs : Array Output) : Array String :=
  outputs.filterMap fun | .error line => some line | _ => none

/-- Content fields describing an error, shared by IOPub and the reply. -/
def errorFields (ename evalue : String) (traceback : Array String) : List (String × Json) :=
  [("ename", ename), ("evalue", evalue), ("traceback", toJson traceback)]

/-- The parts of an execute request that execution depends on. -/
structure ExecuteRequest where
  code : String
  silent : Bool := false
  storeHistory : Bool := true
  /-- Names and the Lean terms to evaluate, or an error for a value that is not a string. -/
  userExpressions : Array (String × Except String String) := #[]

/-- The `user_expressions` of a request's content. -/
def parseUserExpressions (content : Json) : Array (String × Except String String) :=
  match (content.getObjValD "user_expressions").getObj? with
  | .ok fields => fields.foldl (init := #[]) fun acc name expr =>
    acc.push (name, expr.getStr?.mapError fun _ => "a user expression must be a string")
  | .error _ => #[]

/-- Reads an execute request from its content. -/
def ExecuteRequest.ofContent (content : Json) : ExecuteRequest where
  code := fieldD content "code" ""
  silent := fieldD content "silent" false
  storeHistory := fieldD content "store_history" true
  userExpressions := parseUserExpressions content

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

/-- The content and metadata of the reply to an execution. -/
def executeReply (count : Nat) (outcome : CodeOutcome) : Json × Json :=
  let countField := ("execution_count", toJson count)
  let metadata := diagnosticsMetadata outcome.diagnostics
  match outcome.failure with
  | none =>
    (Json.mkObj [("status", "ok"), countField, ("payload", Json.arr #[]),
      ("user_expressions", outcome.userResults)], metadata)
  | some (ename, evalue, traceback) =>
    (Json.mkObj (("status", "error") :: countField :: errorFields ename evalue traceback), metadata)

/-- Describes the stored environments for `%env`. -/
def describeEnvs (s : Engine.State) : String :=
  if s.snapshots.isEmpty then "no stored environments\n"
  else
    let counts := s.snapshots.map (toString ·.executionCount)
    s!"stored environments after executions: {", ".intercalate counts.toList}\n"

/-- Applies a magic command to the engine state, returning its output. -/
def applyMagic (n : Notebook) : Magic → IO (Except String String)
  | .listEnvs => return .ok (describeEnvs (← n.engine.get))
  | .reset => do
    n.engine.modify (·.reset)
    n.onReset
    return .ok "environment reset\n"
  | .restoreEnv c => do
    match (← n.engine.get).snapshot? c with
    | none => return .error s!"no environment stored for execution {c}"
    | some st =>
      n.engine.modify fun s => { s with current := some st }
      return .ok s!"continuing from the environment of execution {c}\n"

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
Waits for code running on another thread.  While waiting, it warns once if an
interrupt is ignored, and gives up when the frontend asks to: code that cannot
be interrupted must not keep the process alive.
-/
partial def awaitCell (f : Frontend) (silent : Bool) (tk : IO.CancelToken)
    (task : Task (Except IO.Error α)) (interruptedAt : Option Nat := none)
    (warned : Bool := false) : IO α := do
  if ← IO.hasFinished task then
    return ← IO.ofExcept task.get
  if ← f.shouldAbandon then
    tk.set
    waitFor task shutdownGraceMs (← IO.monoMsNow)
    throw <| IO.userError "the kernel is shutting down"
  f.onPoll tk
  IO.sleep cellPollMs
  let now ← IO.monoMsNow
  let interruptedAt ← match interruptedAt with
    | some t => pure (some t)
    | none => do pure (if ← tk.isSet then some now else none)
  let overdue := interruptedAt.any (now - · ≥ interruptGraceMs)
  if overdue && !warned && !silent then f.publish #[.stderr unresponsiveNotice]
  awaitCell f silent tk task interruptedAt (warned || overdue)

/--
Runs `act` on a dedicated thread with a fresh cancellation token registered for
interrupts, and waits for it.
-/
def runCancellable (n : Notebook) (f : Frontend) (silent : Bool) (act : IO.CancelToken → IO α) :
    IO α := do
  let tk ← IO.CancelToken.new
  n.currentCancel.set (some tk)
  let task ← IO.asTask (prio := .dedicated) (act tk)
  try awaitCell f silent tk task finally n.currentCancel.set none

/--
Elaborates Lean code, then evaluates the request's user expressions if the code
succeeded.  Returns the error to report, if any, the user expression results,
and the code's diagnostics.
-/
def runCode (n : Notebook) (f : Frontend) (req : ExecuteRequest) (snapshot? : Option Nat)
    (code : String) : IO CodeOutcome := do
  let engine ← n.engine.get
  let publish (r : CommandResult) : IO Unit := do
    unless req.silent do f.publish (← r.messages.mapM renderMessage)
  let (result, userResults) ← runCancellable n f req.silent fun tk => do
    let r ← runCell code engine.current engine.options (cancelTk? := some tk) (onCommand := publish)
      (importer := n.importer)
    let ok := !r.cancelled && !r.messages.any (·.severity == .error)
    let userResults ← if ok && !req.userExpressions.isEmpty then
        evalUserExpressions req.userExpressions r.state (baseOptions engine.options) tk
      else pure (Json.mkObj [])
    return (r, userResults)
  n.engine.modify fun s => (s.commit snapshot? result.state).recordInput code result.base
  let errors := errorLines (← result.messages.mapM renderMessage)
  let diagnostics ← result.messages.mapM diagnostic
  let failure := if result.cancelled then
      some (interruptedName, interruptedText, errors.push interruptedText)
    else errors[0]?.map fun first => (leanErrorName, first, errors)
  return { failure, userResults, diagnostics }

/-- Evaluates user expressions on the current state, for a cell that holds only a magic. -/
def runUserExpressions (n : Notebook) (f : Frontend) (req : ExecuteRequest) : IO Json := do
  if req.userExpressions.isEmpty then return Json.mkObj []
  let engine ← n.engine.get
  let opts := baseOptions engine.options
  runCancellable n f req.silent fun tk => do
    let st ← match engine.current with
      | some st => pure st
      | none => initOnlyState opts n.importer
    evalUserExpressions req.userExpressions st opts tk

/-- Runs an execute request: its magic, if any, then its code. -/
def execute (n : Notebook) (f : Frontend) (req : ExecuteRequest) (count : Nat) : IO CodeOutcome := do
  let snapshot? := if req.storeHistory && !req.silent then some count else none
  match Magic.split req.code with
  | none => runCode n f req snapshot? req.code
  | some (.error e, _) => return { failure := some (leanErrorName, e, #[e]) }
  | some (.ok magic, rest) =>
    match ← applyMagic n magic with
    | .error e => return { failure := some (leanErrorName, e, #[e]) }
    | .ok text =>
      unless req.silent do f.publish #[.stdout text]
      if rest.trimAscii.isEmpty then
        return { userResults := ← runUserExpressions n f req }
      else runCode n f req snapshot? rest

end Leanpyter.Service
