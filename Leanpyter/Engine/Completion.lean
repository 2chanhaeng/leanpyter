import Lean.Server.Completion
import Lean.Server.Completion.EligibleHeaderDecls
import Leanpyter.Engine.Cursor
import Leanpyter.Engine.Chars

/-!
# Completion

Answers `complete_request` with the language server's completion engine.
Its results are neither filtered nor sorted, since editors do fuzzy
matching on their side, so the kernel filters them by the identifier
prefix before the cursor.  Like the language server, the engine leaves the
candidates' types to be resolved on request; the kernel resolves them for
the first `maxResolved` candidates.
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
  stringOfChars ((code.toList.take cursor).reverse.takeWhile isIdentChar).reverse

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

/-- The most candidates whose type is resolved. -/
def maxResolved : Nat := 50

/-- A completion candidate. -/
structure Candidate where
  label : String
  kind? : Option Lsp.CompletionItemKind := none
  /-- The candidate's type, if it was resolved. -/
  detail? : Option String := none

/--
Orders items by label: shorter labels first, then alphabetically, keeping
the first item of each label.
-/
def rankCandidates (items : Array α) (label : α → String) : Array α :=
  let sorted := items.qsort fun a b =>
    (label a).length < (label b).length || ((label a).length == (label b).length && label a < label b)
  sorted.foldl (init := #[]) fun acc i =>
    if acc.back?.any (label · == label i) then acc else acc.push i

/--
The type of a completion item, resolved as the language server does on
`completionItem/resolve`; `none` if it cannot be.
-/
def resolveDetail (fileMap : FileMap) (pos : String.Pos.Raw) (cmd : Syntax) (tree : InfoTree)
    (item : Lsp.ResolvableCompletionItem) : IO (Option String) := do
  if item.detail?.isSome then return item.detail?
  let some { id? := some id, cPos? := some cPos, .. } := item.data? | return none
  try
    let resolved ← Completion.resolveCompletionItem? fileMap pos cmd tree { label := item.label } id cPos
    return resolved.detail?
  catch _ => return none

/-- Completion candidates for the cursor: `(matches, start, end)` in code points. -/
def complete (code : String) (cursor : Nat) (base : Command.State)
    (cancelTk? : Option IO.CancelToken := none) : IO (Array Candidate × Nat × Nat) := do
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
  let items := match found with
    | .ok list => list.items
    | .error _ => #[]
  let ranked := (rankCandidates (items.filter (·.label.startsWith prefix_)) (·.label)).extract 0 maxMatches
  let candidates ← ranked.mapIdxM fun i item => do
    let detail? ← if i < maxResolved && !(← isCancelled cancelTk?) then
        resolveDetail fileMap pos cmd.stx tree item
      else pure item.detail?
    return { label := item.label, kind? := item.kind?, detail? : Candidate }
  return (candidates, start, cursor)

end Leanpyter.Engine
