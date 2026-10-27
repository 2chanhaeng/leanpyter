/-!
# Process helpers

Bindings to `ffi/process.c` for process information that Lean's standard
library does not expose.
-/

namespace Leanpyter.Process

/-- The id of the parent process. -/
@[extern "leanpyter_getppid"]
opaque getParentPid : IO UInt32

/--
The id of the parent process when the executable was loaded, before Lean
initialized its modules.
-/
@[extern "leanpyter_startup_ppid"]
opaque getStartupParentPid : IO UInt32

/-- Whether a process with this id exists, including another user's. -/
@[extern "leanpyter_process_exists"]
opaque processExists (pid : UInt32) : IO Bool

end Leanpyter.Process
