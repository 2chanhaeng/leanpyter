import Leanpyter.Engine.Project
import LeanpyterWeb.Api
import Tests.Harness

/-!
# Tests for the browser entry points and import sharing

Everything runs natively; only the C glue of the WebAssembly build is left out.
-/

namespace Tests.Web

open Lean (Json toJson)
open Leanpyter.Engine LeanpyterWeb

/-- A host that records outputs and reports a fixed amount of memory. -/
structure FakeHost where
  emitted : IO.Ref (Array Json)
  interrupt : IO.Ref Bool
  used : IO.Ref Nat

/-- An empty recording host. -/
def FakeHost.new (used : Nat := 0) : IO FakeHost :=
  return { emitted := ← IO.mkRef #[], interrupt := ← IO.mkRef false, used := ← IO.mkRef used }

/-- The `Host` of a recording host. -/
def FakeHost.host (h : FakeHost) : Host where
  emit j := h.emitted.modify (·.push j)
  interrupted := h.interrupt.get
  clearInterrupt := h.interrupt.set false
  heapUsedBytes := h.used.get
  resetKernelHeartbeats := pure ()

/-- A session over a recording host. -/
def session (used : Nat := 0) (config : Config := {}) : IO (FakeHost × Session) := do
  initSearchPathOnce
  let h ← FakeHost.new used
  return (h, ← Session.new h.host config)
where
  initSearchPathOnce : IO Unit := discard Leanpyter.Engine.initSearchPath

/-- Runs a cell and returns its reply content and metadata. -/
def run (s : Session) (code : String) : IO (Json × Json) := do
  let r ← s.handle "execute" (Json.mkObj [("code", code)])
  return (r.getObjValD "content", r.getObjValD "metadata")

/-- A field of a JSON object, as JSON text. -/
def fieldOf (j : Json) (name : String) : String :=
  (j.getObjValD name).compress

/-- The text of the stream outputs since the last call, joined. -/
def takeStdout (h : FakeHost) : IO String := do
  let outs ← h.emitted.modifyGet (·, #[])
  return String.join <| outs.toList.filterMap fun j =>
    if fieldOf j "type" == "\"stream\"" then (j.getObjValD "text").getStr?.toOption else none

/-- A string field of a reply. -/
def statusOf (reply : Json) : String :=
  (reply.getObjValD "status").getStr?.toOption.getD ""

/-- Cells run, keep their state, and report like the kernel. -/
def executionChecks : IO (Array String) := do
  let (h, s) ← session (used := 7)
  let (r1, m1) ← run s "def x := 41\n#eval x + 1"
  let out1 ← takeStdout h
  let (r2, m2) ← run s "#eval x +"
  let _ ← takeStdout h
  let (r3, _) ← run s "%env"
  let out3 ← takeStdout h
  return checkEq "ok status" (statusOf r1) "ok"
    ++ checkEq "stdout" out1 "42\n"
    ++ checkEq "count" (fieldOf r1 "execution_count") "1"
    ++ checkEq "bytes in use" (fieldOf (m1.getObjValD "leanpyter") "heapUsedBytes") "7"
    ++ checkEq "error status" (statusOf r2) "error"
    ++ check (fieldOf (m2.getObjValD "leanpyter") "diagnostics" != "[]") "diagnostics are reported"
    ++ checkEq "magic" (statusOf r3) "ok"
    ++ check ((out3.splitOn "stored environments after executions: 1, 2").length > 1) s!"%env lists: {out3}"

/-- Editing requests answer the same content as the kernel's. -/
def editingChecks : IO (Array String) := do
  let (_, s) ← session
  let _ ← run s "def someLongName := 1"
  let isComplete ← s.handle "is_complete" (Json.mkObj [("code", "def x :=")])
  let complete ← s.handle "complete" (Json.mkObj [("code", "#check someLong"), ("cursor_pos", (15 : Nat))])
  let found := fieldOf (complete.getObjValD "content") "matches"
  let inspect ← s.handle "inspect" (Json.mkObj [("code", "#check someLongName"), ("cursor_pos", (10 : Nat))])
  return checkEq "is_complete" (statusOf (isComplete.getObjValD "content")) "incomplete"
    ++ checkEq "completion" found "[\"someLongName\"]"
    ++ checkEq "inspection" (fieldOf (inspect.getObjValD "content") "found") "true"

/-- An import list is read once, and each cell still starts from a fresh state. -/
def importSharingChecks : IO (Array String) := do
  let reads ← IO.mkRef 0
  let cache ← IO.mkRef ({} : ImportCache)
  let counting : Importer := fun header opts messages ictx => do
    reads.modify (· + 1)
    freshImport header opts messages ictx
  let importer := cachedImport cache counting
  let first ← runCell "import Init\ndef shared := 1\nopen Nat" none (importer := importer)
  let again ← runCell "import Init\n#check shared" (some first.state) (importer := importer)
  let scope ← runCell "#check succ" (some again.state) (importer := importer)
  let other ← runCell "import Lean.Data.Json\n#eval 1" (some scope.state) (importer := importer)
  let back ← runCell "import Init\n#eval 2" (some other.state) (importer := importer)
  let implicit ← runCell "#eval 3" none (importer := importer)
  let missing ← runCell "import Does.Not.Exist" (some implicit.state) (importer := importer)
  let afterMissing ← runCell "import Does.Not.Exist" (some missing.state) (importer := importer)
  return checkEq "imports read" (← reads.get) 4
    ++ checkEq "imports remembered" (← cache.get).entries.size 2
    ++ check (again.messages.any (·.severity == .error)) "a definition does not survive importing again"
    ++ check (scope.messages.any (·.severity == .error)) "an `open` does not survive importing again"
    ++ check (missing.messages.any (·.severity == .error)) "a missing module is an error"
    ++ check (afterMissing.messages.any (·.severity == .error)) "a failed import is not remembered"

/-- An import that might not fit is refused, the state stays, and no import is wasted. -/
def memoryChecks : IO (Array String) := do
  let config : Config := { memory := { limitBytes := 1000 * mib, importReserveBytes := 100 * mib, warnBytes := 800 * mib } }
  let (h, s) ← session (used := 100 * mib) config
  let (ok1, _) ← run s "import Init\ndef kept := 1"
  let _ ← takeStdout h
  h.used.set (950 * mib)
  let (refused, _) ← run s "import Lean.Data.Json\n#eval 1"
  let refusedEmitted ← h.emitted.get
  let refusedOut ← takeStdout h
  let (cached, _) ← run s "import Init\n#eval 5"
  let cachedOut ← takeStdout h
  let (plain, _) ← run s "#eval 6"
  let plainOut ← takeStdout h
  h.used.set 0
  let (later, _) ← run s "import Lean.Data.Json\n#eval 7"
  return checkEq "first import" (statusOf ok1) "ok"
    ++ checkEq "refusal status" (statusOf refused) "error"
    ++ checkEq "refusal name" (fieldOf refused "ename") (toJson memoryErrorName).compress
    ++ check (refusedEmitted.any (fieldOf · "type" == "\"error\"")) "a refusal is published as an error"
    ++ checkEq "a remembered import still runs" (statusOf cached) "ok"
    ++ check ((cachedOut.splitOn "5\n").length > 1) s!"remembered import output: {cachedOut}"
    ++ check ((refusedOut.splitOn "MiB of the 1000 MiB").length > 1) s!"memory warning: {refusedOut}"
    ++ check ((cachedOut.splitOn "MiB of the 1000 MiB").length == 1) "the warning is given once"
    ++ checkEq "a cell without imports still runs" (statusOf plain) "ok"
    ++ check ((plainOut.splitOn "MiB of the 1000 MiB").length == 1) "the warning is given once"
    ++ checkEq "an import runs again once memory is free" (statusOf later) "ok"

/-- The memory policy's boundary. -/
def policyChecks : Array String :=
  let p : MemoryPolicy := { limitBytes := 100, importReserveBytes := 10 }
  checkEq "fits" (p.refusesImport 90) false ++ checkEq "does not fit" (p.refusesImport 91) true

/-- Errors a browser build reports get an explanation, and missing modules are named. -/
def hintChecks : IO (Array String) := do
  let (h, s) ← session
  let (r, m) ← run s "import Does.Not.Exist"
  let missing := fieldOf (m.getObjValD "leanpyter") "missingModule"
  let _ ← takeStdout h
  return checkEq "missing module status" (statusOf r) "error"
    ++ checkEq "missing module" missing "\"Does\""
    ++ checkEq "object file" (missingModule? "object file '/lib/lean/Std.olean' of module Std does not exist") (some "Std")
    ++ checkEq "other error" (missingModule? "Unknown identifier `x`") none
    ++ check (browserHint? "unsupported operation (error code: 52, function not implemented)").isSome "process hint"
    ++ check (browserHint? "Invalid `meta` definition `_eval`, `HashSet.insert` is not accessible here").isNone
      "no hint for module system errors, which native Lean gives too"
    ++ check (browserHint? "Unknown identifier `x`").isNone "no hint for ordinary errors"

/-- An interrupt request stops the running cell through the host's flag. -/
def interruptChecks : IO (Array String) := do
  let (h, s) ← session
  h.interrupt.set true
  let (cleared, _) ← run s "#eval 1"
  let _ ← takeStdout h
  let setter ← IO.asTask (prio := .dedicated) do
    IO.sleep 300
    h.interrupt.set true
  let slow := "theorem slow : (List.range 200000).foldl (· + ·) 0 = 19999900000 := by decide +kernel"
  let (stopped, _) ← run s slow
  discard <| IO.wait setter
  return checkEq "a stale interrupt is ignored" (statusOf cleared) "ok"
    ++ checkEq "interrupted name" (fieldOf stopped "ename") "\"Interrupted\""

/-- A thread of its own runs the jobs in order, each after `beforeJob`, not on the caller's thread. -/
def spawnerChecks : IO (Array String) := do
  let log ← IO.mkRef (#[] : Array String)
  let spawner ← Leanpyter.Service.Spawner.ownThread (log.modify (·.push "before"))
  let tasks ← (List.range 3).mapM fun i => spawner.run do
    log.modify (·.push s!"job {i}")
    IO.getTID
  let threads ← tasks.mapM fun t => do IO.ofExcept (← IO.wait t)
  return checkEq "order" (← log.get) #["before", "job 0", "before", "job 1", "before", "job 2"]
    ++ checkEq "one thread" threads.eraseDups.length 1
    ++ check (!threads.contains (← IO.getTID)) "not the caller's thread"

/-- Cells run on the session's thread, the same for every cell. -/
def cellThreadChecks : IO (Array String) := do
  let (h, s) ← session
  let _ ← run s "#eval IO.getTID"
  let first ← takeStdout h
  let _ ← run s "#eval IO.getTID"
  let second ← takeStdout h
  return checkEq "the same thread" second first
    ++ check (first != s!"{← IO.getTID}\n") "not the caller's thread"

/-- Strings are rebuilt from characters, with multi-byte ones. -/
def charChecks : Array String :=
  checkEq "whole string" (stringOfChars "aλ→b".toList) "aλ→b"
    ++ checkEq "prefix" (stringOfChars ("aλ→b".toList.take 2)) "aλ"
    ++ checkEq "longer than the string" (stringOfChars ("aλ".toList.take 9)) "aλ"
    ++ checkEq "empty" (stringOfChars "".toList) ""

/-- Settings are read with defaults. -/
def configChecks : Array String :=
  let c := Config.ofJson (Json.mkObj [("snapshotLimit", (3 : Nat)), ("memoryWarnBytes", (5 : Nat))])
  checkEq "snapshot limit" c.snapshotLimit 3
    ++ checkEq "warning" c.memory.warnBytes 5
    ++ checkEq "default path" c.searchPath "/lib/lean"
    ++ checkEq "default limit" c.memory.limitBytes (4096 * mib)

/-- The stored environments honor the session's limit. -/
def snapshotChecks : IO (Array String) := do
  let (_, s) ← session (config := { snapshotLimit := 2 })
  for i in [0:4] do discard <| run s s!"#eval {i}"
  let snapshots := (← s.notebook.engine.get).snapshots.map (·.executionCount)
  return checkEq "newest kept" snapshots #[3, 4]

/-- Unknown request kinds and malformed requests are answered, not thrown. -/
def requestChecks : IO (Array String) := do
  let (_, s) ← session
  let unknown ← s.handleText "nope" "{}"
  let malformed ← s.handleText "execute" "{"
  return check ((unknown.splitOn "unknown request kind").length > 1) s!"unknown kind: {unknown}"
    ++ check ((malformed.splitOn "kernelError").length > 1) s!"malformed: {malformed}"

/-- All tests of the browser entry points. -/
def suite : Suite where
  name := "web"
  run := do
    return (← executionChecks) ++ (← editingChecks) ++ (← importSharingChecks)
      ++ (← memoryChecks) ++ policyChecks ++ (← hintChecks) ++ (← interruptChecks)
      ++ (← spawnerChecks) ++ (← cellThreadChecks)
      ++ charChecks ++ configChecks ++ (← snapshotChecks) ++ (← requestChecks)

end Tests.Web
