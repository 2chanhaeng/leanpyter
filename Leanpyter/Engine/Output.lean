import Lean.Message
import Lean.Data.Json

/-!
# Rendering Lean messages

Maps Lean's messages to Jupyter outputs:

* information (e.g. `#eval`, `#check`, captured stdout) → `stdout` stream,
* warnings → `stderr` stream, prefixed with their position,
* errors → collected into a single `error` output and an error reply.

Positions are relative to the cell: lines start at 1, columns at 1.

The messages are also described as diagnostics in the execute reply's
metadata, under `leanpyter.diagnostics`, for frontends that mark them in the
cell.  There, lines and columns start at 0 and columns count code points.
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

/-- The name of a severity in diagnostics. -/
def severityName : MessageSeverity → String
  | .information => "information"
  | .warning => "warning"
  | .error => "error"

/-- A position in diagnostics: line and column, both 0-based. -/
def positionJson (p : Position) : Json :=
  Json.mkObj [("line", toJson (p.line - 1)), ("column", toJson p.column)]

/--
A message as a diagnostic: its severity, start and end, and text.  A message
without an end position ends where it starts.
-/
def diagnostic (m : Message) : IO Json := do
  return Json.mkObj [
    ("severity", severityName m.severity),
    ("start", positionJson m.pos),
    ("end", positionJson (m.endPos.getD m.pos)),
    ("message", (← m.data.toString).trimAsciiEnd.copy)]

/-- Reply metadata carrying diagnostics. -/
def diagnosticsMetadata (diagnostics : Array Json) : Json :=
  Json.mkObj [("leanpyter", Json.mkObj [("diagnostics", Json.arr diagnostics)])]

/-- Concatenates consecutive stream outputs of the same kind. -/
def coalesce (outputs : Array Output) : Array Output :=
  outputs.foldl (init := #[]) fun acc o =>
    match acc.back?, o with
    | some (.stdout a), .stdout b => acc.pop.push (.stdout (a ++ b))
    | some (.stderr a), .stderr b => acc.pop.push (.stderr (a ++ b))
    | _, _ => acc.push o

end Leanpyter.Engine
