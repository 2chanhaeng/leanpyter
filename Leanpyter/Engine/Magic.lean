/-!
# Magic commands

A cell whose first line starts with `%` begins with a magic command; the
remaining lines are ordinary Lean code.  Lean has no command starting with
`%`, so magics never shadow Lean syntax.

* `%env` lists the stored environments by execution count.
* `%env <n>` continues from the environment left by execution `<n>`.
* `%reset` drops the environment and the stored ones; the next code starts
  from `Init` only.

The magic line is replaced by an empty line, so positions in errors from the
remaining code match the cell's line numbers.
-/

namespace Leanpyter.Engine

/-- A parsed magic command. -/
inductive Magic where
  | listEnvs
  | restoreEnv (executionCount : Nat)
  | reset
  deriving Repr, BEq

/-- Parses the words of a magic line (without the leading `%`). -/
def Magic.ofWords : List String → Except String Magic
  | ["env"] => .ok .listEnvs
  | ["env", n] => match n.toNat? with
    | some n => .ok (.restoreEnv n)
    | none => .error s!"%env expects an execution count, got '{n}'"
  | ["reset"] => .ok .reset
  | words => .error s!"unknown magic '%{" ".intercalate words}'"

/--
Splits a cell into its magic command, if any, and the remaining code.
Blank lines before the magic are ignored.  In the remaining code, the
blank lines and the magic line are kept as empty lines.
-/
def Magic.split (code : String) : Option (Except String Magic × String) :=
  let lines := code.splitOn "\n"
  let blanks := lines.takeWhile (·.trimAscii.isEmpty) |>.length
  match lines.drop blanks with
  | first :: rest =>
    let first := first.trimAscii.copy
    if first.startsWith "%" then
      let words := (first.drop 1).toString.splitOn " " |>.filter (!·.isEmpty)
      some (Magic.ofWords words, "\n".intercalate (List.replicate (blanks + 1) "" ++ rest))
    else none
  | [] => none

end Leanpyter.Engine
