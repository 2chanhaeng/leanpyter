import Lean.Elab.InfoTree
import Leanpyter.Engine.Runner
import Leanpyter.Engine.Chars

/-!
# Cursor positions

Jupyter reports cursor positions in Unicode code points; Lean positions
are UTF-8 byte offsets.
-/

namespace Leanpyter.Engine

open Lean Elab

/--
Normalizes a request's code and cursor: line endings become `\n`, as
Lean's parser does, and the cursor is clamped to the code and moved
accordingly.
-/
def normalizeInput (code : String) (cursor : Nat) : String × Nat :=
  let cursor := min cursor code.length
  (code.crlfToLf, (stringOfChars (code.toList.take cursor)).crlfToLf.length)

/-- The byte position of the `n`-th code point of `code`. -/
def codepointToPos (code : String) (n : Nat) : String.Pos.Raw :=
  ⟨(stringOfChars (code.toList.take n)).utf8ByteSize⟩

/-- The number of code points before a byte position. -/
def posToCodepoint (code : String) (pos : String.Pos.Raw) : Nat :=
  (String.Pos.Raw.extract code 0 pos).length

/-- Whether a command's source range contains `pos`, end included. -/
def CommandResult.contains (c : CommandResult) (pos : String.Pos.Raw) : Bool :=
  match c.stx.getPos?, c.stx.getTailPos? with
  | some start, some stop => start ≤ pos && pos ≤ stop
  | _, _ => false

/-- The command at `pos`, with its info tree. -/
def CellResult.commandAt? (r : CellResult) (pos : String.Pos.Raw) :
    Option (CommandResult × InfoTree) :=
  r.commands.findSome? fun c =>
    if c.contains pos then c.infoTree?.map (c, ·) else none

end Leanpyter.Engine
