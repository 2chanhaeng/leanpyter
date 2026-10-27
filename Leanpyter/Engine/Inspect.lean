import Lean.Elab.InfoTree.Util
import Lean.Meta.PPGoal
import Leanpyter.Engine.Cursor

/-!
# Inspection

Answers `inspect_request` like a hover in the editor: the type and
documentation of the identifier at the cursor, and the proof goals there.
-/

namespace Leanpyter.Engine

open Lean Elab

/-- Hover text (Markdown) of the term at `pos`, if any. -/
def hoverAt? (tree : InfoTree) (pos : String.Pos.Raw) : IO (Option String) := do
  let some iwc := tree.hoverableInfoAtM? (m := Id) pos | return none
  let some fmt ← iwc.info.fmtHover? iwc.ctx | return none
  return some (toString fmt.fmt)

/-- The pretty-printed goals at `pos`, as in the editor's goal view. -/
def goalsAt (fileMap : FileMap) (tree : InfoTree) (pos : String.Pos.Raw) :
    IO (List String) := do
  let results := tree.goalsAt? fileMap pos
  let goals ← results.mapM fun res => do
    let ti := res.tacticInfo
    let (mctx, goals) :=
      if res.useAfter then (ti.mctxAfter, ti.goalsAfter) else (ti.mctxBefore, ti.goalsBefore)
    let ci := { res.ctxInfo with mctx }
    ci.runMetaM {} (goals.mapM fun g => return toString (← Meta.ppGoal g))
  return goals.flatten

/-- Renders goals as a Markdown block. -/
def goalsMarkdown : List String → String
  | [] => "**Goals:** no goals"
  | goals => "**Goals:**\n\n" ++ "\n\n".intercalate (goals.map (s!"```lean\n{·}\n```"))

/--
Inspects the code at a cursor (in code points) on top of the given state:
the hover information at or just before the cursor and the goals there.
Returns Markdown, or `none` when there is nothing to show.
-/
def inspect (code : String) (cursor : Nat) (base : Command.State)
    (cancelTk? : Option IO.CancelToken := none) : IO (Option String) := do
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
  let goalText := if goals.isEmpty && (tree.goalsAt? r.inputCtx.fileMap pos).isEmpty then none
    else some (goalsMarkdown goals)
  let parts := [hover, goalText].filterMap id
  return if parts.isEmpty then none else some ("\n\n***\n\n".intercalate parts)

end Leanpyter.Engine
