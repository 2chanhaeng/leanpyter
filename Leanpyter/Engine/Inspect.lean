import Lean.Elab.InfoTree.Util
import Lean.Widget.InteractiveGoal
import Leanpyter.Engine.Cursor

/-!
# Inspection

Answers `inspect_request` like a hover in the editor: the type and
documentation of the identifier at the cursor, and the proof goals there.
The goals are also given as JSON, split into case name, hypotheses, and
target like the editor's goal view, for frontends that show them apart.
-/

namespace Leanpyter.Engine

open Lean Elab

/-- Hover text (Markdown) of the term at `pos`, if any. -/
def hoverAt? (tree : InfoTree) (pos : String.Pos.Raw) : IO (Option String) := do
  let some iwc := tree.hoverableInfoAtM? (m := Id) pos | return none
  let some fmt ← iwc.info.fmtHover? iwc.ctx | return none
  return some (toString fmt.fmt)

/-- The goals at `pos`, as in the editor's goal view. -/
def goalsAt (fileMap : FileMap) (tree : InfoTree) (pos : String.Pos.Raw) :
    IO (List Widget.InteractiveGoal) := do
  let results := tree.goalsAt? fileMap pos
  let goals ← results.mapM fun res => do
    let ti := res.tacticInfo
    let (mctx, goals) :=
      if res.useAfter then (ti.mctxAfter, ti.goalsAfter) else (ti.mctxBefore, ti.goalsBefore)
    let ci := { res.ctxInfo with mctx }
    ci.runMetaM {} (goals.mapM Widget.goalToInteractive)
  return goals.flatten

/-- Renders goals as a Markdown block. -/
def goalsMarkdown : List Widget.InteractiveGoal → String
  | [] => "**Goals:** no goals"
  | goals => "**Goals:**\n\n" ++ "\n\n".intercalate (goals.map fun g => s!"```lean\n{g.pretty}\n```")

/--
A goal as JSON: its case name (or `null`), its hypotheses with their names,
type, and value (or `null`), the prefix before the target (e.g. `⊢ `), and
the target.
-/
def goalJson (g : Widget.InteractiveGoal) : Json :=
  Json.mkObj [
    ("name", toJson g.userName?),
    ("hypotheses", Json.arr <| g.hyps.map fun h => Json.mkObj [
      ("names", toJson h.names),
      ("type", h.type.stripTags),
      ("value", toJson (h.val?.map (·.stripTags)))]),
    ("prefix", g.goalPrefix),
    ("target", g.type.stripTags)]

/-- What an inspection found at a cursor. -/
structure Inspection where
  /-- The hover information and the goals, as Markdown. -/
  markdown : String
  /-- The goals as JSON, if the cursor is in a tactic proof; empty when none are left. -/
  goals? : Option (Array Json) := none

/--
Inspects the code at a cursor (in code points) on top of the given state:
the hover information at or just before the cursor and the goals there.
Returns `none` when there is nothing to show.
-/
def inspect (code : String) (cursor : Nat) (base : Command.State)
    (cancelTk? : Option IO.CancelToken := none) : IO (Option Inspection) := do
  let (code, cursor) := normalizeInput code cursor
  let pos := codepointToPos code cursor
  let r ← speculate code base pos cancelTk?
  let some (_, tree) := r.commandAt? pos | return none
  -- Frontends usually send the position right after the identifier.  The
  -- node at the cursor itself may then be an enclosing one, such as a
  -- binary operator spanning the space after the identifier.
  let before := codepointToPos code (cursor - 1)
  let chars := code.toList
  let afterIdent := cursor > 0 && (chars[cursor - 1]?).any isIdRest &&
    !(chars[cursor]?).any isIdRest
  let (first, second) := if afterIdent then (before, pos) else (pos, before)
  let hover ← match ← hoverAt? tree first with
    | some h => pure (some h)
    | none => hoverAt? tree second
  let goals ← goalsAt r.inputCtx.fileMap tree pos
  let inTactic := !goals.isEmpty || !(tree.goalsAt? r.inputCtx.fileMap pos).isEmpty
  let goalText := if inTactic then some (goalsMarkdown goals) else none
  let parts := [hover, goalText].filterMap id
  if parts.isEmpty then return none
  return some { markdown := "\n\n***\n\n".intercalate parts
                goals? := if inTactic then some (goals.toArray.map goalJson) else none }

end Leanpyter.Engine
