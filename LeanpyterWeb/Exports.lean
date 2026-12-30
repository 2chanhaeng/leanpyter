import Lean.Util.Path
import LeanpyterWeb.Api

/-!
# C entry points of the browser build

Only linked into the WebAssembly build, with `web/glue.c`, which defines the
`leanpyter_web_*` functions declared here.  `LeanpyterWeb.Api` holds everything
that can be tested natively.
-/

namespace LeanpyterWeb

open Lean (Json)

/-- Sends JSON text to the frontend. -/
@[extern "leanpyter_web_emit"]
opaque emitText (text : @& String) : IO Unit

/-- Whether the frontend set the interrupt flag. -/
@[extern "leanpyter_web_interrupted"]
opaque interruptedFlag : IO Bool

/-- Clears the interrupt flag. -/
@[extern "leanpyter_web_clear_interrupt"]
opaque clearInterruptFlag : IO Unit

/-- Bytes allocated on the WebAssembly heap. -/
@[extern "leanpyter_web_heap_used"]
opaque heapUsed : IO UInt32

/-- Resets the current thread's count of the kernel's heartbeats. -/
@[extern "leanpyter_web_reset_kernel_heartbeats"]
opaque resetKernelHeartbeats : BaseIO Unit

/-- The host that the glue code provides. -/
def glueHost : Host where
  emit j := emitText j.compress
  interrupted := interruptedFlag
  clearInterrupt := clearInterruptFlag
  heapUsedBytes := UInt32.toNat <$> heapUsed
  resetKernelHeartbeats := resetKernelHeartbeats

/-- The session of this worker, once started. -/
initialize current : IO.Ref (Option Session) ← IO.mkRef none

/-- Starts the session from its settings as JSON text. -/
@[export leanpyter_web_init]
def init (config : String) : IO String := do
  let config := Config.ofJson ((Json.parse config).toOption.getD (Json.mkObj []))
  Lean.searchPathRef.set [config.searchPath]
  current.set (some (← Session.new glueHost config))
  return (Json.mkObj [("lean", Lean.versionString), ("githash", Lean.githash)]).compress

/-- Runs a request of a kind, with its content as JSON text. -/
@[export leanpyter_web_request]
def request (kind content : String) : IO String := do
  match ← current.get with
  | some session => session.handleText kind content
  | none => return (Json.mkObj [("kernelError", "the session has not been started")]).compress

end LeanpyterWeb
