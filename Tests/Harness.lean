/-!
# Minimal test harness

A suite is an `IO` action returning the failure messages of its checks.
-/

namespace Tests

/-- A named group of checks; the action returns failure messages. -/
structure Suite where
  name : String
  run : IO (Array String)

/-- Records a failure message unless `ok` holds. -/
def check (ok : Bool) (message : String) : Array String :=
  if ok then #[] else #[message]

/-- Compares two values and describes a mismatch. -/
def checkEq [BEq α] [Repr α] (label : String) (actual expected : α) : Array String :=
  check (actual == expected) s!"{label}: expected {repr expected}, got {repr actual}"

/-- Runs every suite, prints failures, and returns the process exit code. -/
def runSuites (suites : Array Suite) : IO UInt32 := do
  let mut failed := 0
  for suite in suites do
    let failures ← try suite.run catch e => pure #[s!"uncaught exception: {e}"]
    for msg in failures do
      IO.eprintln s!"FAIL [{suite.name}] {msg}"
    failed := failed + failures.size
    IO.println s!"{suite.name}: {if failures.isEmpty then "ok" else s!"{failures.size} failure(s)"}"
  if failed == 0 then
    IO.println "all tests passed"
    return 0
  return 1

end Tests
