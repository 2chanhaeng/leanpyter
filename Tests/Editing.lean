import Leanpyter.Engine.Completion
import Leanpyter.Engine.Inspect
import Leanpyter.Engine.IsComplete
import Leanpyter.Engine.Project
import Leanpyter.Engine.State
import Tests.Harness

/-!
# Tests for inspection, completion, and input completeness
-/

namespace Tests.Editing

open Lean Elab
open Leanpyter.Engine

/-- Lexical completeness verdicts. -/
def completenessChecks : Array String :=
  let cases : List (String × Completeness) := [
    ("#check Nat", .complete),
    ("", .complete),
    ("def nearby := 1", .complete),
    ("def x :=", .incomplete "  "),
    ("theorem t : True := by", .incomplete "  "),
    ("theorem t : True := by\n  trivial", .incomplete "  "),
    ("theorem t : True := by\n  trivial\n", .complete),
    ("#eval (1 +", .incomplete ""),
    ("/- open comment", .incomplete ""),
    ("#eval \"open string", .incomplete ""),
    ("#eval 1) -- stray", .invalid),
    ("#eval 1 -- comment ending in by", .complete),
    ("#eval '('", .complete),
    ("#eval ')'", .complete),
    ("def s := \"x := -- y\"", .complete),
    ("def x' := 1", .complete),
    ("/-- doc -/", .incomplete "  "),
    ("@[simp]", .incomplete "  "),
    ("open Nat in", .incomplete "  "),
    ("def x := 1 -", .incomplete "  "),
    ("def x := 2 *", .incomplete "  "),
    ("example (h : 1 = 1) : True := by simp at *", .complete),
    ("theorem t : True := by\n  ", .complete),
    ("def x :=\n", .complete),
    ("#eval (1 +\n", .incomplete "")]
  cases.foldl (init := #[]) fun acc (code, want) =>
    acc ++ checkEq s!"completeness of {repr code}" (completeness code) want

/-- Cursor conversions and identifier prefixes. -/
def cursorChecks : Array String :=
  checkEq "ascii pos" (codepointToPos "abc" 2) ⟨2⟩
    ++ checkEq "unicode pos" (codepointToPos "α→β" 2) ⟨5⟩
    ++ checkEq "round trip" (posToCodepoint "α→β" ⟨5⟩) 2
    ++ checkEq "dotted prefix" (identifierBefore "#check Nat.su" 13) "Nat.su"
    ++ checkEq "last component" (lastComponent "Nat.su") "su"
    ++ checkEq "no prefix" (identifierBefore "#check (" 8) ""
    ++ checkEq "crlf" (normalizeInput "a\r\nb" 4) ("a\nb", 3)
    ++ checkEq "clamped" (normalizeInput "ab" 50) ("ab", 2)
    ++ checkEq "ranking" (rankCandidates #["sup", "sum_comm", "sum", "sup"] id) #["sum", "sup", "sum_comm"]

/-- A base state with one definition. -/
def baseState : IO Command.State := do
  return (← runCell "def double (n : Nat) : Nat := 2 * n" none).state

/-- Speculation suppresses side effects, also when nested or macro-generated. -/
def speculationChecks : IO (Array String) := do
  let st ← baseState
  let tmp ← IO.FS.createTempDir
  let write (name : String) := s!"IO.FS.writeFile \"{tmp / name}\" \"x\""
  let code := s!"#eval {write "top"}\nset_option pp.all true in #eval {write "nested"}\n" ++
    s!"open Nat in #eval! {write "bang"}\nmacro \"mkfile\" : command => `(#eval {write "macro"})\n" ++
    "mkfile\nrun_cmd IO.FS.writeFile \"" ++ (tmp / "runcmd").toString ++ "\" \"x\""
  let r ← speculate code st code.rawEndPos
  let written ← ["top", "nested", "bang", "macro", "runcmd"].filterM fun (name : String) =>
    (tmp / name).pathExists
  IO.FS.removeDirAll tmp
  let errors := r.messages.filter (·.severity == .error)
  return checkEq "side effects" written []
    ++ checkEq "speculation errors" (← errors.mapM (·.data.toString)) #[]

/-- Hover, goals, and completion through the engine. -/
def engineChecks : IO (Array String) := do
  let st ← baseState
  let hover ← inspect "#eval double 3" 8 st
  let hoverAfter ← inspect "#check double" 13 st
  let hoverBeforeOp ← inspect "#check Nat.succ + 1" 15 st
  let goals ← inspect "example (a : Nat) : double a = 2 * a := by\n  unfold double\n  rfl" 60 st
  let (names, start, stop) ← complete "#eval dou" 9 st
  let (tactics, _, _) ← complete "example : True := by tri" 24 st
  let crlf ← inspect "def a := 1\r\n#check double" 25 st
  let lean ← runCell "import Lean" none
  let (exprs, _, _) ← complete "#check Lean.Exp" 15 lean.state
  let (initOnly, _, _) ← complete "#check Lean.Exp" 15 st
  let md (i : Option Inspection) := i.map (·.markdown)
  let goal := goals.bind (·.goals?) |>.bind (·[0]?)
  let labels (cs : Array Candidate) := cs.map (·.label)
  return check ((md hover).any (·.contains "double (n : Nat) : Nat")) s!"hover: {md hover}"
    ++ check ((md hoverAfter).any (·.contains "double (n : Nat) : Nat"))
      s!"hover after: {md hoverAfter}"
    ++ check ((md hoverBeforeOp).any (·.contains "Nat.succ (n : Nat) : Nat"))
      s!"hover before an operator: {md hoverBeforeOp}"
    ++ check ((md goals).any (·.contains "⊢ 2 * a = 2 * a")) s!"goals: {md goals}"
    ++ checkEq "goal" (goal.map (·.compress)) (some <| Json.compress <| Json.mkObj [
      ("name", Json.null),
      ("hypotheses", Json.arr #[Json.mkObj [
        ("names", toJson #["a"]), ("type", "Nat"), ("value", Json.null)]]),
      ("prefix", "⊢ "), ("target", "2 * a = 2 * a")])
    ++ check ((md hover).isSome && (hover.bind (·.goals?)).isNone) "goals outside a tactic proof"
    ++ checkEq "completion" (labels names) #["double"]
    ++ checkEq "completion detail" (names.map (·.detail?)) #[some "Nat → Nat"]
    ++ checkEq "completion kind" (names.map (·.kind?)) #[some .function]
    ++ checkEq "completion range" (start, stop) (6, 9)
    ++ check ((labels tactics).contains "trivial") s!"tactic completion: {labels tactics}"
    ++ check ((md crlf).any (·.contains "double")) s!"hover with CRLF: {md crlf}"
    ++ check ((labels exprs).contains "Expr") s!"completion after import: {exprs.size} candidates"
    ++ check (!(labels initOnly).contains "Expr") "completion cache not refreshed after imports changed"

/-- An executed cell is inspected on the state it ran on. -/
def inspectionBaseChecks : IO (Array String) := do
  let before ← baseState
  let after := (← runCell "def triple (n : Nat) := 3 * n" (some before)).state
  let s : State := ({ current := some after } : State).recordInput "def triple (n : Nat) := 3 * n" before
  let hover ← match s.inspectionBase? "def triple (n : Nat) := 3 * n" with
    | some base => inspect "def triple (n : Nat) := 3 * n" 5 base
    | none => pure none
  return check (hover.any (·.markdown.contains "triple (n : Nat) : Nat"))
      s!"re-inspected cell: {hover.map (·.markdown)}"
    ++ check ((s.inspectionBase? "#eval 1").isSome) "other code uses the current state"

/-- The first cell and import cells are inspected on the state after their imports. -/
def importBaseChecks : IO (Array String) := do
  let first := "theorem t1 (n : Nat) : n + 0 = n := by\n  simp"
  let firstResult ← runCell first none
  let goals ← inspect first (first.length - 2) firstResult.base
  let imports := "import Lean\n#check Lean.Elab.Command.elabCommand"
  let importResult ← runCell imports (some (← baseState))
  let hover ← inspect imports (imports.length - 3) importResult.base
  return check (goals.any (·.markdown.contains "**Goals:** no goals"))
      s!"first cell goals: {goals.map (·.markdown)}"
    ++ checkEq "no goals as JSON" (goals.bind (·.goals?) |>.map (·.size)) (some 0)
    ++ check (hover.any (·.markdown.contains "elabCommand"))
      s!"import cell hover: {hover.map (·.markdown)}"

/-- All editing tests. -/
def suite : Suite where
  name := "editing"
  run := do
    discard initSearchPath
    return completenessChecks ++ cursorChecks ++ (← speculationChecks) ++ (← engineChecks)
      ++ (← inspectionBaseChecks) ++ (← importBaseChecks)

end Tests.Editing
