import Lean.Message

/-!
# Rendering Lean messages

Maps Lean's messages to Jupyter outputs:

* information (e.g. `#eval`, `#check`, captured stdout) → `stdout` stream,
* warnings → `stderr` stream, prefixed with their position,
* errors → collected into a single `error` output and an error reply.

Positions are relative to the cell: lines start at 1, columns at 1.
-/

namespace Leanpyter.Engine

open Lean

/-- A Jupyter output produced by a Lean message. -/
inductive Output where
  | stdout (text : String)
  | stderr (text : String)
  | error (line : String)
  deriving Repr, BEq

/-- `line:column` of a message, 1-based. -/
def positionText (m : Message) : String :=
  s!"{m.pos.line}:{m.pos.column + 1}"

/-- Ensures text ends with a newline, keeping everything else intact. -/
def withNewline (text : String) : String :=
  if text.endsWith "\n" then text else text ++ "\n"

/-- Renders a message as a Jupyter output. -/
def renderMessage (m : Message) : IO Output := do
  let text ← m.data.toString
  return match m.severity with
    | .information => .stdout (withNewline text)
    | .warning => .stderr (withNewline s!"{positionText m}: warning: {text}")
    | .error => .error s!"{positionText m}: error: {text.trimAsciiEnd.copy}"

/-- Concatenates consecutive stream outputs of the same kind. -/
def coalesce (outputs : Array Output) : Array Output :=
  outputs.foldl (init := #[]) fun acc o =>
    match acc.back?, o with
    | some (.stdout a), .stdout b => acc.pop.push (.stdout (a ++ b))
    | some (.stderr a), .stderr b => acc.pop.push (.stderr (a ++ b))
    | _, _ => acc.push o

end Leanpyter.Engine
