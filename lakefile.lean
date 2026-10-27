import Lake
open Lake DSL System

/-- Installation prefix of libzmq, read from `LEANPYTER_ZMQ_PREFIX`. -/
def zmqPrefix : FilePath := run_io do
  return (← IO.getEnv "LEANPYTER_ZMQ_PREFIX").getD "/usr"

/-- Directory with libzmq's headers (`LEANPYTER_ZMQ_INCLUDE_DIR`). -/
def zmqIncludeDir : FilePath := run_io do
  return (← IO.getEnv "LEANPYTER_ZMQ_INCLUDE_DIR").getD (zmqPrefix / "include").toString

/-- File name of libzmq's shared library on this platform. -/
def zmqLibName : String := s!"libzmq.{sharedLibExt}"

/--
Directories that may hold libzmq, in order: `LEANPYTER_ZMQ_LIB_DIR`, then
`<prefix>/lib`, Debian-style multiarch directories `<prefix>/lib/*-linux-gnu`,
and `<prefix>/lib64`.
-/
def zmqLibCandidates : IO (Array FilePath) := do
  if let some dir ← IO.getEnv "LEANPYTER_ZMQ_LIB_DIR" then return #[dir]
  let lib := zmqPrefix / "lib"
  let entries ← if ← lib.isDir then lib.readDir else pure #[]
  let multiarch := entries.filter (·.fileName.endsWith "-linux-gnu")
    |>.map (·.path) |>.qsort (·.toString < ·.toString)
  return #[lib] ++ multiarch ++ #[zmqPrefix / "lib64"]

/--
Absolute path of libzmq's shared library.  It is linked by full path rather
than `-L`/`-l`: a `-L` directory such as `/opt/homebrew/lib` or
`/usr/lib/<multiarch>` would otherwise take precedence over the toolchain's
bundled static gmp, libuv, OpenSSL, and glibc stubs.
-/
def zmqLibrary : FilePath := run_io do
  for dir in ← zmqLibCandidates do
    if ← (dir / zmqLibName).pathExists then return dir / zmqLibName
  return zmqPrefix / "lib" / zmqLibName

package leanpyter where
  version := v!"0.1.0"
  description := "A Jupyter kernel for Lean 4, written in Lean 4"
  license := "MIT"
  moreLinkArgs := #[zmqLibrary.toString]

/-- Object file of the C shim between Lean and libzmq. -/
target zmq_shim.o pkg : FilePath := do
  let oFile := pkg.buildDir / "ffi" / "zmq_shim.o"
  let srcJob ← inputTextFile <| pkg.dir / "ffi" / "zmq_shim.c"
  let includes := #["-I", (← getLeanIncludeDir).toString, "-I", zmqIncludeDir.toString]
  buildO oFile srcJob includes #["-fPIC", "-O2", "-Wall"] "cc" getLeanTrace

/-- Static library linked into every binary that uses `Leanpyter.Zmq`. -/
target libzmqshim pkg : FilePath := do
  let o ← zmq_shim.o.fetch
  buildStaticLib (pkg.staticLibDir / nameToStaticLib "zmqshim") #[o]

lean_lib Leanpyter where
  moreLinkObjs := #[libzmqshim]

@[default_target]
lean_exe leanpyter where
  root := `Main
  supportInterpreter := true

lean_lib Tests where
  globs := #[.submodules `Tests]

@[test_driver]
lean_exe tests where
  root := `Tests.Main

/-- Echo server used by the Python protocol tests of the ZeroMQ bindings. -/
lean_exe «zmq-echo» where
  root := `Tests.ZmqEcho

/-- Signed message echo server used by the Python protocol tests. -/
lean_exe «wire-echo» where
  root := `Tests.WireEcho
