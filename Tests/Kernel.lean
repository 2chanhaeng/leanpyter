import Leanpyter.Kernel.Replay
import Tests.Harness

/-!
# Tests for kernel helpers
-/

namespace Tests.Kernel

open Leanpyter.Kernel

/-- Records signatures in order, returning which were accepted. -/
def recordAll (h : DigestHistory) (sigs : List String) : List Bool :=
  (sigs.foldl (init := ([], h)) fun (acc, h) sig =>
    let (fresh, h) := h.record sig
    (acc ++ [fresh], h)).1

/-- Replays are rejected, empty signatures ignored, and old entries evicted. -/
def replayChecks : Array String :=
  let small : DigestHistory := { limit := 2 }
  checkEq "replay" (recordAll {} ["a", "b", "a"]) [true, true, false]
    ++ checkEq "unsigned" (recordAll {} ["", ""]) [true, true]
    ++ checkEq "eviction" (recordAll small ["a", "b", "c", "a", "c"]) [true, true, true, true, false]

/-- All kernel helper tests. -/
def suite : Suite where
  name := "kernel"
  run := return replayChecks

end Tests.Kernel
