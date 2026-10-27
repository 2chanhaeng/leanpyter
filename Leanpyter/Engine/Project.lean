import Lean.Data.Json
import Lean.Util.Path

/-!
# Lake projects

Notebooks usually live inside a Lake project whose modules (e.g. Mathlib)
they import.  At startup the kernel looks for the project, starting at
`LEANPYTER_PROJECT` if set and otherwise at the working directory and its
ancestors, and adds the project's `LEAN_PATH` to the module search path.

`.olean` files can only be read by the Lean build that wrote them, so a
project pinned to another toolchain, or whose `.olean` files were written by
another Lean, is reported and ignored.  So is a project
whose dependencies have not been fetched: `lake env` would clone them, which
can take minutes (Mathlib) while the kernel is not answering yet.
-/

namespace Leanpyter.Engine

open System

/-- Files that mark the root of a Lake project. -/
def lakefileNames : List String := ["lakefile.lean", "lakefile.toml"]

/-- Whether a directory is the root of a Lake project. -/
def isProjectRoot (dir : FilePath) : IO Bool :=
  lakefileNames.anyM fun (name : String) => (dir / name).pathExists

/-- The nearest directory, from `start` upwards, that is a Lake project. -/
partial def findProjectRoot (start : FilePath) : IO (Option FilePath) := do
  if ← isProjectRoot start then return some start
  match start.parent with
  | some parent => if parent == start then return none else findProjectRoot parent
  | none => return none

/--
The Lean version named by a `lean-toolchain` file, e.g. `4.35.0` for
`leanprover/lean4:v4.35.0` or `nightly-2026-10-01` for a nightly.  Other
forms (channels such as `stable`, local toolchains) are returned unchanged.
-/
def toolchainVersion (toolchain : String) : String :=
  let name := toolchain.trimAscii.copy
  let afterColon := (name.splitOn ":").getLast!
  if afterColon.startsWith "v" then (afterColon.drop 1).toString else afterColon

/-- How a project relates to the kernel. -/
inductive ProjectStatus where
  /-- Usable: its `LEAN_PATH` entries are added to the search path. -/
  | ready (root : FilePath) (leanPath : SearchPath)
  /-- Found but unusable; the message explains why. -/
  | unusable (root : FilePath) (reason : String)
  | none

/-- Whether a toolchain name is a release version such as `4.35.0`. -/
def isVersion (toolchain : String) : Bool :=
  toolchain.front.isDigit

/--
Whether a toolchain version names this Lean build, when the name tells: a
release such as `4.35.0` or `4.36.0-rc1`, or a dated nightly.  Channels such
as `stable` and local toolchains give `none`; their `.olean` files are
checked instead.
-/
def toolchainMatches? (wanted : String) : Option Bool :=
  if isVersion wanted then some (wanted == Lean.versionString)
  else if wanted.startsWith "nightly-" then
    some (Lean.version.specialDesc == wanted || Lean.versionString.endsWith s!"-{wanted}")
  else none

/-- Whether `needle` occurs in `bytes`. -/
def containsBytes (bytes needle : ByteArray) : Bool :=
  (List.range (bytes.size + 1 - needle.size)).any fun i =>
    (bytes.extract i (i + needle.size)).data == needle.data

/-- How many leading bytes of an `.olean` file hold its header. -/
def oleanHeaderSize : Nat := 128

/--
Whether an `.olean` file was written by this Lean build: its header records
the git hash of the Lean that wrote it, and other builds refuse to load it.
A build without a git hash (a local development build) is not checked.
-/
def oleanMatches (file : FilePath) : IO Bool := do
  if Lean.githash.isEmpty then return true
  let header ← IO.FS.withFile file .read (·.read oleanHeaderSize.toUSize)
  return containsBytes header Lean.githash.toUTF8

/-- An `.olean` file under `dir`, preferring shallower ones. -/
partial def findOlean (dir : FilePath) : IO (Option FilePath) := do
  let entries ← try dir.readDir catch _ => return none
  if let some e := entries.find? (·.path.extension == some "olean") then return some e.path
  for e in entries do
    if ← e.path.isDir then
      if let some file ← findOlean e.path then return some file
  return none

/-- Search path entries outside the toolchain's own library. -/
def withoutToolchainLib (sysroot : FilePath) (leanPath : SearchPath) : SearchPath :=
  let toolchainLib := (sysroot / "lib" / "lean").toString
  leanPath.filter (!·.toString.startsWith toolchainLib)

/-- An `.olean` file built for the project, outside the toolchain's own library. -/
def projectOlean (sysroot : FilePath) (leanPath : SearchPath) : IO (Option FilePath) := do
  for dir in withoutToolchainLib sysroot leanPath do
    if let some file ← findOlean dir then return some file
  return none

/-- How long `lake env` may take, in milliseconds. -/
def lakeEnvTimeoutMs : Nat := 30000

/--
Where Lake may find a package listed in a manifest: a Git package in the
packages directory, a local `path` package at its `dir` (relative to the
project), or with `copy` set also at its copy in the packages directory.
-/
def packageDirs (root packagesDir : FilePath) (entry : Lean.Json) :
    Option (String × List FilePath) := do
  let name ← (entry.getObjValAs? String "name").toOption
  let copied := root / packagesDir / name
  match (entry.getObjValAs? String "type").toOption with
  | some "path" =>
    let dir := root / (← (entry.getObjValAs? String "dir").toOption)
    let copy := (entry.getObjValAs? Bool "copy").toOption.getD false
    return (name, if copy then [dir, copied] else [dir])
  | _ => return (name, [copied])

/--
Packages listed in `lake-manifest.json` that Lake would have to fetch.
Throws if the manifest is missing, since `lake env` would then resolve and
clone the dependencies.
-/
def missingPackages (root : FilePath) : IO (Array String) := do
  let manifest := root / "lake-manifest.json"
  unless ← manifest.pathExists do
    throw <| IO.userError "it has no lake-manifest.json; run `lake build` in it first"
  let json ← IO.ofExcept <| Lean.Json.parse (← IO.FS.readFile manifest)
  let packagesDir := (json.getObjValAs? String "packagesDir").toOption.getD ".lake/packages"
  let packages := (json.getObjValAs? (Array Lean.Json) "packages").toOption.getD #[]
  let dirs := packages.filterMap (packageDirs root packagesDir)
  let missing ← dirs.filterM fun (_, candidates) => not <$> candidates.anyM fun (dir : FilePath) => dir.pathExists
  return missing.map (·.1)

/-- Waits for a child process for at most `timeoutMs`, killing it after. -/
partial def waitWithTimeout (child : IO.Process.Child cfg) (timeoutMs : Nat)
    (start : Nat) : IO (Option UInt32) := do
  if let some code ← child.tryWait then return some code
  if (← IO.monoMsNow) - start ≥ timeoutMs then
    child.kill
    return none
  IO.sleep 50
  waitWithTimeout child timeoutMs start

/-- Runs `lake env printenv LEAN_PATH` with the toolchain's own `lake`. -/
def projectLeanPath (sysroot root : FilePath) : IO SearchPath := do
  let missing ← missingPackages root
  unless missing.isEmpty do
    throw <| IO.userError <|
      s!"its dependencies are not fetched ({", ".intercalate missing.toList}); " ++
      "run `lake exe cache get` (Mathlib) or `lake build` in it first"
  let child ← IO.Process.spawn {
    cmd := (sysroot / "bin" / "lake").toString
    args := #["env", "printenv", "LEAN_PATH"]
    cwd := root, stdin := .null, stdout := .piped, stderr := .piped }
  let out ← IO.asTask child.stdout.readToEnd
  let err ← IO.asTask child.stderr.readToEnd
  let some code ← waitWithTimeout child lakeEnvTimeoutMs (← IO.monoMsNow)
    | throw <| IO.userError s!"`lake env` did not finish within {lakeEnvTimeoutMs / 1000} s"
  let out ← IO.ofExcept out.get
  if code != 0 then
    let err ← IO.ofExcept err.get
    throw <| IO.userError s!"`lake env` failed: {err.trimAscii}"
  return SearchPath.parse out.trimAscii.copy

/-- Locates the project for the kernel and checks its toolchain. -/
def detectProject (sysroot : FilePath) : IO ProjectStatus := do
  let root? ← match ← IO.getEnv "LEANPYTER_PROJECT" with
    | some dir =>
      -- An explicit project must be a project itself; no search upwards.
      if ← isProjectRoot dir then pure (some (FilePath.mk dir))
      else return .unusable dir "LEANPYTER_PROJECT does not name a directory with a lakefile"
    | none => findProjectRoot (← IO.currentDir)
  let some root := root? | return .none
  let toolchainFile := root / "lean-toolchain"
  if ← toolchainFile.pathExists then
    let wanted := toolchainVersion (← IO.FS.readFile toolchainFile)
    if toolchainMatches? wanted == some false then
      return .unusable root
        s!"the project uses Lean {wanted} but the kernel was built with Lean {Lean.versionString}"
  try
    let leanPath ← projectLeanPath sysroot root
    if let some file ← projectOlean sysroot leanPath then
      unless ← oleanMatches file do
        return .unusable root <|
          s!"its .olean files (e.g. {file}) were built by another Lean than the kernel's " ++
          s!"Lean {Lean.versionString}; rebuild it with that toolchain"
    return .ready root leanPath
  catch e =>
    return .unusable root (toString e)

/--
Initializes the module search path: the project's `LEAN_PATH` if one is
usable, then `LEAN_PATH` from the environment, then the toolchain.
Returns a notice for the user when a project was found but not used.
-/
def initSearchPath : IO (Option String) := do
  let sysroot ← Lean.findSysroot
  match ← detectProject sysroot with
  | .ready _ sp =>
    -- `lake env` lists the toolchain's library too; `initSearchPath` adds it.
    Lean.initSearchPath sysroot (withoutToolchainLib sysroot sp)
    return Option.none
  | .unusable root reason =>
    Lean.initSearchPath sysroot
    return some s!"leanpyter: ignoring the Lake project at {root}: {reason}\n"
  | .none =>
    Lean.initSearchPath sysroot
    return Option.none

end Leanpyter.Engine
