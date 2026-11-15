import Lean.Elab.Command

/-!
# Notebook state

The command state carried from cell to cell, plus a snapshot after every
execution so `%env <n>` can go back to an earlier environment.
-/

namespace Leanpyter.Engine

open Lean Elab

/--
How many snapshots are kept by default.  Each may hold a different imported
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
  Recently executed cells and the state each ran on, newest last, so
  inspection can re-elaborate a cell without clashing with its own
  definitions.
  -/
  inputs : Array (String × Command.State) := #[]
  /-- An `Init`-only state for inspection before any cell has run. -/
  initState? : Option Command.State := none
  /-- How many snapshots and recorded inputs are kept. -/
  snapshotLimit : Nat := maxSnapshots

/--
Makes the state after an execution current.  Executions stored in history
(`snapshot? = some executionCount`) are also kept as snapshots, dropping
the oldest beyond `snapshotLimit`.
-/
def State.commit (s : State) (snapshot? : Option Nat) (st : Command.State) : State :=
  let snapshots := match snapshot? with
    | some executionCount => s.snapshots.push { executionCount, state := st }
    | none => s.snapshots
  { s with current := some st
           snapshots := snapshots.extract (snapshots.size - s.snapshotLimit) snapshots.size }

/--
Remembers the state a cell's commands ran on (after its imports), keeping
the newest `snapshotLimit`.
-/
def State.recordInput (s : State) (code : String) (base : Command.State) : State :=
  let inputs := (s.inputs.filter (·.1 != code)).push (code, base)
  { s with inputs := inputs.extract (inputs.size - s.snapshotLimit) inputs.size }

/--
The state to inspect a cell on: the state its last execution ran on, or
else the current state.
-/
def State.inspectionBase? (s : State) (code : String) : Option Command.State :=
  (s.inputs.findRev? (·.1 == code)).map (·.2) <|> s.current

/-- The snapshot left by an execution, if stored. -/
def State.snapshot? (s : State) (executionCount : Nat) : Option Command.State :=
  (s.snapshots.findRev? (·.executionCount == executionCount)).map (·.state)

/-- Drops the current environment and the snapshots, freeing their memory. -/
def State.reset (s : State) : State :=
  { s with current := none, snapshots := #[], inputs := #[] }

/-- Drops every state, so nothing here refers to an imported environment. -/
def State.forgetAll (s : State) : State :=
  { s.reset with initState? := none }

end Leanpyter.Engine
