import Lean.Elab.Frontend
import Lean.Elab.Import

/-!
# Cell elaboration

Runs a notebook cell through Lean's frontend, one command at a time, on top
of the `Command.State` left by the previous cell.

This mirrors `Lean.Elab.Frontend.processCommands` and the `processInput`
function of leanprover-community/repl, with two differences:

* `Frontend.runCommandElabM` hardcodes `cancelTk? := none`, so the command
  loop is reimplemented here to inject a cancellation token.
* Elaboration is synchronous (`Elab.async := false`).  With asynchronous
  elaboration an interrupted theorem can stay in the environment without a
  kernel-checked proof.
-/

namespace Leanpyter.Engine

open Lean Elab

/-- The outcome of elaborating one command. -/
structure CommandResult where
  stx : Syntax
  messages : Array Message
  infoTree? : Option InfoTree

/-- The outcome of elaborating one cell. -/
structure CellResult where
  /-- The state to carry into the next cell. -/
  state : Command.State
  /-- The state the cell's commands started from, after its imports. -/
  base : Command.State
  inputCtx : Parser.InputContext
  /-- Messages from the header (imports), if the cell had one. -/
  headerMessages : Array Message
  commands : Array CommandResult
  /-- Whether the cancellation token stopped the cell early. -/
  cancelled : Bool

/-- Every message of the cell in source order. -/
def CellResult.messages (r : CellResult) : Array Message :=
  r.headerMessages ++ r.commands.flatMap (·.messages)

/-- Options every cell is elaborated with. -/
def baseOptions (opts : Options) : Options :=
  Elab.async.set opts false

/-- Whether the token, if any, has been set. -/
def isCancelled (cancelTk? : Option IO.CancelToken) : IO Bool :=
  match cancelTk? with
  | some tk => tk.isSet
  | none => pure false

/-- Turns text written to stdout/stderr by a command into an info message. -/
def outputMessage (ictx : Parser.InputContext) (pos : String.Pos.Raw) (out : String) :
    Array Message :=
  if out.isEmpty then #[]
  else #[{ fileName := ictx.fileName, severity := .information
           pos := ictx.fileMap.toPosition pos, data := out }]

/--
Elaborates one command with an injected cancellation token.  Output written
to stdout/stderr is captured as a message, snapshot tasks (e.g. linters)
are awaited so all messages are reported, and an interrupted command leaves
the state unchanged.
-/
def elabCommand (ictx : Parser.InputContext) (st : Command.State) (stx : Syntax)
    (pos : String.Pos.Raw) (cancelTk? : Option IO.CancelToken) :
    IO (Command.State × CommandResult) := do
  let opts := st.scopes.head!.opts
  let ref ← IO.mkRef { st with messages := .empty, traceState := {}, snapshotTasks := #[] }
  let ctx : Command.Context := {
    fileName := ictx.fileName, fileMap := ictx.fileMap, cmdPos := pos
    snap? := none, cancelTk? }
  let (out, _) ← IO.FS.withIsolatedStreams (isolateStderr := Core.stderrAsMessages.get opts) do
    EIO.toBaseIO <|
      Command.withLoggingExceptions
        (discard getResetInfoTrees *> Command.elabCommandTopLevel stx) ctx ref
  let st' ← ref.get
  -- Decide before awaiting snapshot tasks, so a command that finished is
  -- not rolled back by an interrupt arriving while its linters run.
  let interrupted ← isCancelled cancelTk?
  if let some tk := cancelTk? then
    tk.onSet (st'.snapshotTasks.forM (·.cancelRec))
  let pending : Language.SnapshotTree := ⟨{ diagnostics := .empty }, st'.snapshotTasks⟩
  let asyncMessages := pending.getAll.flatMap (·.diagnostics.msgLog.toArray)
  let infoState := st'.infoState.substituteLazy.get
  let result : CommandResult := {
    stx
    messages := st'.messages.toArray ++ outputMessage ictx pos out ++ asyncMessages
    infoTree? := infoState.trees[0]? }
  if interrupted then return (st, result)
  let next := { st' with
    messages := .empty, snapshotTasks := #[]
    infoState := { enabled := st.infoState.enabled } }
  return (next, result)

/--
Parses and elaborates commands until the end of input or cancellation.
`onCommand` is called after each command so output can be streamed.
`transform` may rewrite a parsed command or drop it (`none`), and parsing
stops before any command that starts after `untilPos?`.
-/
partial def processCommands (ictx : Parser.InputContext) (ps : Parser.ModuleParserState)
    (st : Command.State) (cancelTk? : Option IO.CancelToken)
    (onCommand : CommandResult → IO Unit) (acc : Array CommandResult := #[])
    (transform : Syntax → Option Syntax := some) (untilPos? : Option String.Pos.Raw := none) :
    IO (Command.State × Array CommandResult × Bool) := do
  if ← isCancelled cancelTk? then return (st, acc, true)
  let scope := st.scopes.head!
  let pmctx : Parser.ParserModuleContext := {
    env := st.env, options := scope.opts
    currNamespace := scope.currNamespace, openDecls := scope.openDecls }
  let pos := ps.pos
  let (stx, ps', parseMessages) := Parser.parseCommand ictx pmctx ps .empty
  if stx.isOfKind ``Parser.Command.eoi then
    if !parseMessages.hasUnreported then return (st, acc, false)
    let r : CommandResult := { stx, messages := parseMessages.toArray, infoTree? := none }
    onCommand r
    return (st, acc.push r, false)
  if untilPos?.any (stx.getPos?.getD pos > ·) then return (st, acc, false)
  -- `#exit` and a misplaced `import` end the input after being elaborated,
  -- which reports the latter as an error.
  let terminal := Parser.isTerminalCommand stx
  let some stx' := transform stx
    | if terminal then return (st, acc, false)
      else processCommands ictx ps' st cancelTk? onCommand acc transform untilPos?
  let (st', r) ← elabCommand ictx st stx' pos cancelTk?
  let r := { r with stx, messages := parseMessages.toArray ++ r.messages }
  onCommand r
  if terminal then return (st', acc.push r, false)
  processCommands ictx ps' st' cancelTk? onCommand (acc.push r) transform untilPos?

/-- Whether a parsed header imports anything (or declares a module). -/
def headerIsEmpty (header : TSyntax ``Parser.Module.header) : Bool :=
  header.raw.getArgs.all (·.getNumArgs == 0)

/-- Turns a parsed header into an environment, adding to the given messages. -/
abbrev Importer :=
  TSyntax ``Parser.Module.header → Options → MessageLog → Parser.InputContext →
    IO (Environment × MessageLog)

/-- Imports a header's modules from the search path. -/
def freshImport : Importer := fun header opts messages ictx =>
  Elab.processHeader header opts messages ictx (trustLevel := 1024)

/-- Elaborates a header into a fresh command state. -/
def processImports (ictx : Parser.InputContext) (header : TSyntax ``Parser.Module.header)
    (messages : MessageLog) (opts : Options) (importer : Importer := freshImport) :
    IO (Command.State × MessageLog) := do
  -- `importModules` resets the flag that allows running initializers.
  unsafe enableInitializersExecution
  let (env, messages) ← importer header opts messages ictx
  return ({ Command.mkState env {} opts with infoState.enabled := true }, messages)

/-- A fresh command state importing only `Init`. -/
def initOnlyState (opts : Options) (importer : Importer := freshImport) : IO Command.State := do
  let ictx := Parser.mkInputContext "" "<init>"
  let (header, _, messages) ← Parser.parseHeader ictx
  return (← processImports ictx header messages opts importer).1

/-- Syntax without its positions, as of a text that is no longer the one being read. -/
partial def withoutPositions : Syntax → Syntax
  | .node _ kind args => .node .none kind (args.map withoutPositions)
  | .atom _ val => .atom .none val
  | .ident _ rawVal val preresolved => .ident .none rawVal val preresolved
  | .missing => .missing

/--
Takes the positions from the `variable` binders a cell leaves open.  Lean
elaborates them again in every later declaration; their positions are in this
cell's text, and in the next cell's they would lie inside whatever command
is there, where the unused-variables linter takes them for binders of that
command and reports them.
-/
def detachVariables (st : Command.State) : Command.State :=
  { st with scopes := st.scopes.map fun scope =>
      { scope with varDecls := scope.varDecls.map fun decl => ⟨withoutPositions decl.raw⟩ } }

/--
Runs one cell.  A cell that starts with `import` (or the first cell) gets a
fresh environment; any other cell continues from `prev?`.  `onCommand` gets
the header's messages, if any, before the commands'.
-/
def runCell (input : String) (prev? : Option Command.State) (opts : Options := {})
    (cancelTk? : Option IO.CancelToken := none) (fileName : String := "<cell>")
    (onCommand : CommandResult → IO Unit := fun _ => pure ())
    (importer : Importer := freshImport) : IO CellResult := do
  let opts := baseOptions opts
  let ictx := Parser.mkInputContext input fileName
  -- Commands are parsed from the end of the header even when it is empty:
  -- the header parser consumes leading whitespace and comments, which the
  -- command parser would otherwise report as an unexpected end of input.
  let (header, ps, headerMessages) ← Parser.parseHeader ictx
  let (st, headerMessages) ← match prev? with
    | some st =>
      if headerIsEmpty header then pure (st, MessageLog.empty)
      else processImports ictx header headerMessages opts importer
    | none => processImports ictx header headerMessages opts importer
  -- Report the header like a command, so warnings such as deprecated
  -- imports are shown too.
  unless headerMessages.toList.isEmpty do
    onCommand { stx := header, messages := headerMessages.toArray, infoTree? := none }
  if headerMessages.hasErrors then
    -- A failed import yields an empty environment; keep the previous one,
    -- or start from `Init` alone.
    let state ← match prev? with
      | some st => pure st
      | none => initOnlyState opts importer
    return { state, base := state, inputCtx := ictx, headerMessages := headerMessages.toArray
             commands := #[], cancelled := false }
  let (state, commands, cancelled) ← processCommands ictx ps st cancelTk? onCommand
  return { state := detachVariables state, base := st, inputCtx := ictx
           headerMessages := headerMessages.toArray, commands, cancelled }

end Leanpyter.Engine

namespace Leanpyter.Engine

open Lean Elab

/--
Macros installed before speculative elaboration.  Macros take precedence
over elaborators, so they also catch `#eval` nested in `set_option ... in`,
`open ... in`, or `#guard_msgs in`, and `#eval` produced by user macros.
-/
def speculationPreamble : String := "
macro_rules | `(#eval $e) => `(#check $e)
macro_rules | `(#eval! $e) => `(#check $e)
macro_rules | `(run_cmd $_) => `(#check ())
macro_rules | `(run_elab $_) => `(#check ())
macro_rules | `(run_meta $_) => `(#check ())
macro_rules | `(tactic| run_tac $_) => `(tactic| skip)
"

/-- Commands with side effects that speculative elaboration skips. -/
def effectfulCommands : List SyntaxNodeKind :=
  [``Parser.Command.exit, ``Lean.runCmd, ``Lean.runElab, ``Lean.runMeta]

/--
Rewrites a top-level command for speculative elaboration: `#eval e`
becomes `#check e`, so its term is elaborated without running it, and
commands with side effects are dropped.  Nested occurrences are handled
by `speculationPreamble`.
-/
def speculativeCommand (stx : Syntax) : Option Syntax :=
  let kind := stx.getKind
  if kind == ``Parser.Command.eval || kind == ``Parser.Command.evalBang then
    some <| Syntax.node .none ``Parser.Command.check
      #[Syntax.atom stx[0].getHeadInfo "#check", stx[1]]
  else if effectfulCommands.contains kind then none
  else some stx

/--
Elaborates a cell without committing anything, for hover and completion.
`base` should be the state the cell's commands run on: the one they started
from in its last execution if it was executed, so its definitions do not
clash with themselves.  Imports are skipped, side effects are suppressed (user-defined
elaborators still run, as in the editor), and elaboration stops after the
command at `untilPos` or when `cancelTk?` is set.
-/
def speculate (input : String) (base : Command.State) (untilPos : String.Pos.Raw)
    (cancelTk? : Option IO.CancelToken := none) (opts : Options := {}) : IO CellResult := do
  let prepared ← runCell speculationPreamble (some base) opts
  let ictx := Parser.mkInputContext input "<cell>"
  let (_, ps, _) ← Parser.parseHeader ictx
  let (state, commands, cancelled) ← processCommands ictx ps prepared.state cancelTk?
    (fun _ => pure ()) (transform := speculativeCommand) (untilPos? := some untilPos)
  return { state, base := prepared.state, inputCtx := ictx, headerMessages := #[], commands
           cancelled }

end Leanpyter.Engine
