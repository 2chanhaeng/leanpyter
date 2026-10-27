import Lean.Server.Completion
import Lean.Server.Completion.EligibleHeaderDecls
import Leanpyter.Engine.Cursor

/-!
# Completion

Answers `complete_request` with the language server's completion engine.
Its results are neither filtered nor sorted, since editors do fuzzy
matching on their side, so the kernel filters them by the identifier
prefix before the cursor.
-/

namespace Leanpyter.Engine

open Lean Elab Server

/-- The most matches returned to the frontend. -/
def maxMatches : Nat := 500

/-- Whether a character can be part of a (possibly dotted) identifier. -/
def isIdentChar (c : Char) : Bool :=
  isIdRest c || c == '.'

/-- The identifier text right before a code point offset. -/
def identifierBefore (code : String) (cursor : Nat) : String :=
  String.ofList ((code.toList.take cursor).reverse.takeWhile isIdentChar).reverse

/-- The part of a dotted identifier after its last dot. -/
def lastComponent (ident : String) : String :=
  (ident.splitOn ".").getLast!

/-- The imported modules the language server's completion cache was built for. -/
initialize completionHeader : IO.Ref (Array Name) ← IO.mkRef #[]

/--
Drops the completion engine's process-wide cache of imported declarations
when the imports changed; the language server never changes imports
within a process, but notebook cells do.
-/
def refreshCompletionCache (env : Environment) : IO Unit := do
  let modules := env.allImportedModuleNames
  unless modules == (← completionHeader.get) do
    Completion.eligibleHeaderDeclsMutex.atomically (set (none : Option Completion.EligibleHeaderDecls))
    completionHeader.set modules

/-- Orders candidates: shorter names first, then alphabetically. -/
def rankCandidates (labels : Array String) : Array String :=
  let sorted := labels.qsort fun a b => a.length < b.length || (a.length == b.length && a < b)
  sorted.foldl (init := #[]) fun acc l => if acc.back? == some l then acc else acc.push l

/-- Completion candidates for the cursor: `(matches, start, end)` in code points. -/
def complete (code : String) (cursor : Nat) (base : Command.State)
    (cancelTk? : Option IO.CancelToken := none) : IO (Array String × Nat × Nat) := do
  let cursor := min cursor code.length
  let (normalized, normCursor) := normalizeInput code cursor
  let prefix_ := lastComponent (identifierBefore normalized normCursor)
  let start := cursor - prefix_.length
  let pos := codepointToPos normalized normCursor
  let r ← speculate normalized base pos cancelTk?
  let some (cmd, tree) := r.commandAt? pos | return (#[], start, cursor)
  refreshCompletionCache r.state.env
  let fileMap := r.inputCtx.fileMap
  let tk ← RequestCancellationToken.new
  let found ← CancellableM.run tk <|
    Completion.find? "file:///cell.lean" (fileMap.utf8PosToLspPos pos) fileMap pos cmd.stx tree {}
  let labels : Array String := match found with
    | .ok list => list.items.map (·.label)
    | .error _ => #[]
  let candidates := rankCandidates (labels.filter (·.startsWith prefix_))
  return (candidates.extract 0 maxMatches, start, cursor)

end Leanpyter.Engine
