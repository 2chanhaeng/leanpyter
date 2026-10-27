import Lean.Elab.Command

/-!
# Notebook state

The command state carried from cell to cell, plus a snapshot after every
execution so `%env <n>` can go back to an earlier environment.
-/

namespace Leanpyter.Engine

open Lean Elab

/--
How many snapshots are kept.  Each may hold a different imported
environment, so they are bounded to cap memory use.
-/
def maxSnapshots : Nat := 32

/-- The environment left by one execution. -/
structure Snapshot where
  executionCount : Nat
  state : Command.State

/-- The engine state shared by successive executions. -/
structure State where
  /-- The state the next cell continues from; `none` before any cell. -/
  current : Option Command.State := none
  snapshots : Array Snapshot := #[]
  /-- Options applied to fresh environments. -/
  options : Options := {}

/--
Makes the state after an execution current.  Executions stored in history
(`snapshot? = some executionCount`) are also kept as snapshots, dropping
the oldest beyond `maxSnapshots`.
-/
def State.commit (s : State) (snapshot? : Option Nat) (st : Command.State) : State :=
  let snapshots := match snapshot? with
    | some executionCount => s.snapshots.push { executionCount, state := st }
    | none => s.snapshots
  { s with current := some st
           snapshots := snapshots.extract (snapshots.size - maxSnapshots) snapshots.size }

/-- The snapshot left by an execution, if stored. -/
def State.snapshot? (s : State) (executionCount : Nat) : Option Command.State :=
  (s.snapshots.findRev? (·.executionCount == executionCount)).map (·.state)

/-- Drops the current environment and the snapshots, freeing their memory. -/
def State.reset (s : State) : State := { s with current := none, snapshots := #[] }

end Leanpyter.Engine
