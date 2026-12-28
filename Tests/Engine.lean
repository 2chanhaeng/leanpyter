import Leanpyter.Engine.Magic
import Leanpyter.Engine.Output
import Leanpyter.Engine.Project
import Leanpyter.Engine.Runner
import Leanpyter.Engine.State
import Tests.Harness

/-!
# Tests for the execution engine
-/

namespace Tests.Engine

open Lean Elab
open Leanpyter.Engine

/-- Renders a cell's messages as Jupyter outputs. -/
def outputs (r : CellResult) : IO (Array Output) :=
  r.messages.mapM renderMessage

/-- Runs cells in sequence, carrying the state, and returns their outputs. -/
def runCells (cells : List String) : IO (Array (Array Output)) := do
  let mut st? : Option Command.State := none
  let mut results := #[]
  for code in cells do
    let r ← runCell code st?
    st? := some r.state
    results := results.push (← outputs r)
  return results

/-- Definitions persist across cells and outputs map to streams. -/
def cellChecks : IO (Array String) := do
  let rs ← runCells [
    "def x := 41",
    "#eval x + 1\n#check x",
    "def y : Nat := \"oops\"\n#eval x",
    "example : Nat := sorry",
    "#eval IO.println \"hi\""]
  return checkEq "first cell" rs[0]! #[]
    ++ checkEq "eval and check" rs[1]! #[.stdout "42\n", .stdout "x : Nat\n"]
    ++ check (match rs[2]!.toList with
        | [.error e, .stdout "41\n"] => e.startsWith "1:16: error: Type mismatch"
        | _ => false) "an error cell should report the error and continue"
    ++ checkEq "warning" rs[3]! #[.stderr "1:1: warning: declaration uses `sorry`\n"]
    ++ checkEq "IO output" rs[4]! #[.stdout "hi\n"]

/-- Cells with only comments, failed imports, and misplaced imports. -/
def robustnessChecks : IO (Array String) := do
  let rs ← runCells [
    "def keep := 1", "-- just a note", "  \n\n", "/- block -/",
    "import Nonexistent.Module", "#eval keep",
    "def u := 2\nimport Lean\ndef v := 3", "#eval u", "#eval IO.print \"a  \""]
  let failedImport := rs[4]!.any fun | .error e => e.contains "Nonexistent" | _ => false
  let misplaced := rs[6]!.any fun | .error e => e.contains "import" | _ => false
  return checkEq "comment cell" rs[1]! #[] ++ checkEq "blank cell" rs[2]! #[]
    ++ checkEq "block comment cell" rs[3]! #[]
    ++ check failedImport s!"a failed import should be reported: {repr rs[4]!}"
    ++ checkEq "state kept after a failed import" rs[5]! #[.stdout "1\n"]
    ++ check misplaced s!"a misplaced import should be reported: {repr rs[6]!}"
    ++ checkEq "commands before a misplaced import are kept" rs[7]! #[.stdout "2\n"]
    ++ checkEq "trailing spaces are kept" rs[8]! #[.stdout "a  \n"]

/-- Snapshots are bounded and dropped by a reset. -/
def snapshotChecks : IO (Array String) := do
  let st := Command.mkState (← mkEmptyEnvironment)
  let s := (List.range (maxSnapshots + 5)).foldl (fun s n => s.commit (some n) st) ({} : State)
  let s := s.commit none st
  return checkEq "bounded" s.snapshots.size maxSnapshots
    ++ checkEq "oldest dropped" (s.snapshots[0]?.map (·.executionCount)) (some 5)
    ++ checkEq "reset" s.reset.snapshots.size 0

/-- Options, namespaces, and `open`s persist across cells. -/
def scopeChecks : IO (Array String) := do
  let rs ← runCells [
    "set_option pp.all true", "#check (1 : Nat)",
    "set_option pp.all false\nnamespace Foo\ndef y := 2", "end Foo\nopen Foo", "#check y"]
  return checkEq "set_option persists" rs[1]! #[.stdout "@OfNat.ofNat.{0} Nat (nat_lit 1) (instOfNatNat (nat_lit 1)) : Nat\n"]
    ++ checkEq "namespace and open persist" rs[4]! #[.stdout "Foo.y : Nat\n"]

/--
`variable`s stay open across cells, and a later cell's commands, whose text
lies where the binders did in their own cell, are not told the binders are
unused.
-/
def variableChecks : IO (Array String) := do
  let rs ← runCells [
    "variable (b : Nat) (n m : Nat)",
    "example : 1 = 1 := rfl\n\nexample : 2 = 2 := rfl",
    "theorem uses : b = b := rfl\n#check uses"]
  return checkEq "no warning of variables of another cell" rs[1]! #[]
    ++ checkEq "variables persist" rs[2]! #[.stdout "uses (b : Nat) : b = b\n"]

/-- A cell starting with `import` gets a fresh environment. -/
def importChecks : IO (Array String) := do
  let rs ← runCells ["def x := 1", "import Lean\n#check Lean.Expr", "#check x"]
  return checkEq "import cell" rs[1]! #[.stdout "Lean.Expr : Type\n"]
    ++ check (match rs[2]!.toList with
        | [.error e] => e.startsWith "1:8: error: Unknown identifier"
        | _ => false) s!"definitions before an import cell should be gone: {repr rs[2]!}"

/-- A set cancellation token stops the cell before the next command. -/
def cancelChecks : IO (Array String) := do
  let tk ← IO.CancelToken.new
  tk.set
  let r ← runCell "def x := 1\n#eval x" none (cancelTk? := some tk)
  return check r.cancelled "a cancelled cell should report cancellation"
    ++ checkEq "no commands ran" r.commands.size 0

/-- Magic parsing. -/
def magicChecks : Array String :=
  let parse (code : String) := (Magic.split code).map fun (m, rest) => (m.toOption, rest)
  checkEq "plain code" (parse "#eval 1") none
    ++ checkEq "env list" (parse "%env") (some (some .listEnvs, ""))
    ++ checkEq "env restore keeps line numbers" (parse "\n%env 3\n#eval 1")
        (some (some (.restoreEnv 3), "\n\n#eval 1"))
    ++ checkEq "reset" (parse "%reset") (some (some .reset, ""))
    ++ checkEq "unknown" (parse "%bogus") (some (none, ""))

/-- Consecutive streams of the same kind are merged. -/
def coalesceChecks : Array String :=
  checkEq "coalesce" (coalesce #[.stdout "a", .stdout "b", .stderr "c", .error "e", .stdout "d"])
    #[.stdout "ab", .stderr "c", .error "e", .stdout "d"]

/-- Unfetched dependencies are detected from the manifest. -/
def manifestChecks : IO (Array String) := do
  let tmp ← IO.FS.createTempDir
  let noManifest ← try discard <| missingPackages tmp; pure false catch _ => pure true
  IO.FS.writeFile (tmp / "lake-manifest.json") <| "{\"packagesDir\": \".lake/packages\", " ++
    "\"packages\": [{\"type\": \"git\", \"name\": \"a\"}, {\"type\": \"git\", \"name\": \"b\"}, " ++
    "{\"type\": \"path\", \"name\": \"c\", \"dir\": \"deps/c\"}, " ++
    "{\"type\": \"path\", \"name\": \"d\", \"dir\": \"deps/d\", \"copy\": true}, " ++
    "{\"type\": \"path\", \"name\": \"e\", \"dir\": \"deps/e\", \"copy\": true}]}"
  IO.FS.createDirAll (tmp / ".lake" / "packages" / "a")
  IO.FS.createDirAll (tmp / ".lake" / "packages" / "e")
  IO.FS.createDirAll (tmp / "deps" / "c")
  let missing ← missingPackages tmp
  IO.FS.removeDirAll tmp
  return check noManifest "a project without a manifest should be rejected"
    ++ checkEq "missing packages" missing #["b", "d"]

/-- The `.olean` header check, against the toolchain's own library and a foreign file. -/
def oleanChecks : IO (Array String) := do
  let sysroot ← Lean.findSysroot
  let own ← oleanMatches (sysroot / "lib" / "lean" / "Init.olean")
  let tmp ← IO.FS.createTempDir
  let foreign := tmp / "lib" / "Foreign.olean"
  IO.FS.createDirAll (tmp / "lib")
  IO.FS.writeFile foreign ("olean\x02\x014.0.0" ++ "".pushn '0' 40)
  let found ← projectOlean sysroot [sysroot / "lib" / "lean", tmp]
  let foreignMatches ← oleanMatches foreign
  IO.FS.removeDirAll tmp
  return check own "the toolchain's Init.olean should match"
    ++ check (!foreignMatches) "a foreign .olean should not match"
    ++ checkEq "project .olean found outside the toolchain" found (some foreign)

/-- Toolchain parsing and project discovery. -/
def projectChecks : IO (Array String) := do
  let tmp ← IO.FS.createTempDir
  let nested := tmp / "a" / "b"
  IO.FS.createDirAll nested
  IO.FS.writeFile (tmp / "lakefile.toml") "name = \"p\"\n"
  let found ← findProjectRoot nested
  let outside ← findProjectRoot "/"
  IO.FS.removeDirAll tmp
  return checkEq "release" (toolchainVersion "leanprover/lean4:v4.35.0\n") "4.35.0"
    ++ checkEq "rc" (toolchainVersion "leanprover/lean4:v4.36.0-rc1") "4.36.0-rc1"
    ++ checkEq "nightly" (toolchainVersion "leanprover/lean4:nightly-2026-10-01")
        "nightly-2026-10-01"
    ++ checkEq "found from a subdirectory" (found.map (·.toString)) (some tmp.toString)
    ++ checkEq "no project at the root" (outside.map (·.toString)) none
    ++ check (isVersion "4.35.0" && !isVersion "stable" && !isVersion "nightly-2026-10-01")
        "release versions are recognized"
    ++ checkEq "own release" (toolchainMatches? Lean.versionString) (some true)
    ++ checkEq "other release" (toolchainMatches? "4.0.0") (some false)
    ++ checkEq "other nightly" (toolchainMatches? "nightly-2000-01-01") (some false)
    ++ checkEq "channel" (toolchainMatches? "stable") none
    ++ (← manifestChecks) ++ (← oleanChecks)

/-- All engine tests. -/
def suite : Suite where
  name := "engine"
  run := do
    discard initSearchPath
    return (← cellChecks) ++ (← robustnessChecks) ++ (← snapshotChecks) ++ (← scopeChecks)
      ++ (← variableChecks)
      ++ (← importChecks) ++ (← cancelChecks) ++ magicChecks
      ++ coalesceChecks ++ (← projectChecks)

end Tests.Engine
