import Leanpyter.Engine.Completion
import Leanpyter.Engine.Inspect
import Leanpyter.Engine.IsComplete
import Leanpyter.Kernel.Handlers

/-!
# Editing support

Handlers for `is_complete_request`, `inspect_request`, and
`complete_request`.  Inspection and completion elaborate the cell
speculatively on top of the current environment without committing it.
They run on their own thread, can be interrupted, and are abandoned after
`speculationTimeoutMs`, since frontends send inspection requests as the
cursor moves.
-/

namespace Leanpyter.Kernel

open Lean (Json toJson)
open Leanpyter.Engine

/-- Answers `is_complete_request` with a lexical check. -/
def isComplete : Handler := fun _ msg => do
  let content := match completeness (contentD msg "code" "") with
    | .complete => Json.mkObj [("status", "complete")]
    | .invalid => Json.mkObj [("status", "invalid")]
    | .incomplete indent => Json.mkObj [("status", "incomplete"), ("indent", indent)]
  return some { msgType := "is_complete_reply", content }

/-- How long inspection and completion may take, in milliseconds. -/
def speculationTimeoutMs : UInt32 := 3000

/--
The state to elaborate a request's code on: the state the same code last
ran on, else the current state, else an `Init`-only state built once.
-/
def inspectionBase (k : Context) (code : String) : IO Lean.Elab.Command.State := do
  let s ← k.engine.get
  if let some st := s.inspectionBase? code then return st
  if let some st := s.initState? then return st
  let st ← initOnlyState (baseOptions s.options)
  k.engine.modify ({ · with initState? := some st })
  return st

/-- How long cancelled speculation may keep the shell thread waiting. -/
def speculationGraceMs : Nat := 200

/-- How often the shell thread checks on speculation, in milliseconds. -/
def speculationPollMs : UInt32 := 10

/--
Waits for speculation running on another thread.  Its token is set after
`speculationTimeoutMs`; once it is set, by the timeout or an interrupt, the
shell thread waits `speculationGraceMs` more and then gives up (`none`).
-/
partial def awaitSpeculation (tk : IO.CancelToken) (task : Task (Except IO.Error α))
    (start : Nat) (cancelledAt : Option Nat := none) : IO (Option α) := do
  if ← IO.hasFinished task then return some (← IO.ofExcept task.get)
  let now ← IO.monoMsNow
  let cancelledAt ← match cancelledAt with
    | some t => pure (some t)
    | none =>
      if now - start ≥ speculationTimeoutMs.toNat then do tk.set; pure (some now)
      else pure (if ← tk.isSet then some now else none)
  if cancelledAt.any (now - · ≥ speculationGraceMs) then return none
  IO.sleep speculationPollMs
  awaitSpeculation tk task start cancelledAt

/-- Whether speculation abandoned earlier is still running. -/
def speculationStillRunning (k : Context) : IO Bool := do
  match ← k.abandonedSpeculation.get with
  | some task => IO.hasFinished task <&> (!·)
  | none => return false

/--
Runs speculative work on its own thread with a cancellation token that
interrupts and the timeout set, answering `fallback` if it does not stop in
time.  Code that ignores the token, such as a looping user-defined
elaborator, then keeps running on its thread, but the shell channel goes on;
until it ends, further speculation answers `fallback` at once.
-/
def withSpeculationBudget (k : Context) (fallback : α) (act : IO.CancelToken → IO α) :
    IO α := do
  if ← speculationStillRunning k then return fallback
  let tk ← IO.CancelToken.new
  k.currentCancel.set (some tk)
  let task ← IO.asTask (prio := .dedicated) (act tk)
  try
    match ← awaitSpeculation tk task (← IO.monoMsNow) with
    | some a => return a
    | none =>
      k.abandonedSpeculation.set (some (task.map fun _ => ()))
      return fallback
  finally k.currentCancel.set none

/-- The MIME type of the goals in `inspect_reply`: `{"goals": [...]}` of `Engine.goalJson`. -/
def goalsMime : String := "application/vnd.leanpyter.goals+json"

/--
Answers `inspect_request` with hover information and goals as Markdown and,
in a tactic proof, with the goals as JSON.
-/
def inspect : Handler := fun k msg => do
  let code := contentD msg "code" ""
  let cursor := contentD msg "cursor_pos" code.length
  let base ← inspectionBase k code
  let found? ← withSpeculationBudget k none (Engine.inspect code cursor base <| some ·)
  let data := match found? with
    | some found =>
      let text : List (String × Json) := [("text/markdown", found.markdown), ("text/plain", found.markdown)]
      Json.mkObj <| text ++ found.goals?.toList.map fun goals =>
        (goalsMime, Json.mkObj [("goals", Json.arr goals)])
    | none => Json.mkObj []
  return okReply "inspect_reply" [
    ("found", found?.isSome), ("data", data), ("metadata", Json.mkObj [])]

/-- A candidate in `metadata.leanpyter.items`: its LSP `CompletionItemKind` and type, or `null`. -/
def candidateJson (c : Engine.Candidate) : Json :=
  Json.mkObj [("label", c.label), ("kind", toJson c.kind?), ("detail", toJson c.detail?)]

/--
Answers `complete_request` with the language server's completions.  The
reply's `metadata.leanpyter.items` describes each match, in the same order.
-/
def complete : Handler := fun k msg => do
  let code := contentD msg "code" ""
  let cursor := contentD msg "cursor_pos" code.length
  let base ← inspectionBase k code
  let (candidates, start, stop) ← withSpeculationBudget k (#[], cursor, cursor)
    (Engine.complete code cursor base <| some ·)
  return okReply "complete_reply" [
    ("matches", toJson (candidates.map (·.label))), ("cursor_start", start), ("cursor_end", stop),
    ("metadata", Json.mkObj [("leanpyter", Json.mkObj [("items", Json.arr (candidates.map candidateJson))])])]

end Leanpyter.Kernel
