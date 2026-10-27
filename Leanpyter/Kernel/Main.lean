import Leanpyter.Engine.Project
import Leanpyter.Kernel.Dispatch
import Leanpyter.Kernel.Loop

/-!
# Kernel entry point

Binds the five Jupyter sockets, runs heartbeat and control on dedicated
threads and shell on the calling thread, and tears everything down once a
shutdown is requested.
-/

namespace Leanpyter.Kernel

open Leanpyter.Protocol

/-- How long unsent messages may delay closing a socket, in milliseconds. -/
def lingerMs : Int := 1000

/-- Opens a socket and binds it to the connection's port. -/
def bindSocket (zmq : Zmq.Context) (info : ConnectionInfo) (type : Zmq.SocketType)
    (port : Nat) : IO Zmq.Socket := do
  let sock ← zmq.socket type
  sock.setLinger lingerMs
  sock.bind (info.endpoint port)
  return sock

/--
Runs `act` on a dedicated thread, then closes `sock` on that thread.  If
the loop ends for any reason, including an exception, the whole kernel
shuts down rather than running without that channel.
-/
def spawnOwning (k : Context) (sock : Zmq.Socket) (act : IO Unit) :
    IO (Task (Except IO.Error Unit)) :=
  IO.asTask (prio := .dedicated) do
    try act finally
      k.requestShutdown .stop
      sock.close

/--
The parent to watch, like ipykernel's parent poller: the process that
started the kernel, as recorded when the executable was loaded.  Jupyter's
`JPY_PARENT_PID` is not trusted, since a wrapper (e.g. `mise exec` or
`conda run`) may sit in between.  A kernel started by init (pid 1) is not
watched.
-/
def watchedParentPid : IO (Option UInt32) := do
  let ppid ← Process.getStartupParentPid
  return if ppid ≤ 1 then none else some ppid

/-- The largest process id: `pid_t` is a signed 32-bit integer. -/
def maxPid : Nat := 2 ^ 31 - 1

/--
Whether the kernel was orphaned before it was even loaded, given that
`JPY_PARENT_PID` names another process than init: that process no longer
exists, or the kernel started under init, as ipykernel's parent poller
also judges.  A subreaper (Linux) may adopt the kernel instead of init, so
the first check does not rely on the parent id.  Values that are not
process ids are ignored.
-/
def orphanedAtStartup : IO Bool := do
  let some jupyter := (← IO.getEnv "JPY_PARENT_PID").bind String.toNat?
    | return false
  if jupyter ≤ 1 || jupyter > maxPid then return false
  let ppid ← Process.getStartupParentPid
  return ppid == 1 || !(← Process.processExists jupyter.toUInt32)

/-- Runs the kernel described by a connection file until shutdown. -/
def run (connectionFile : System.FilePath) : IO Unit := do
  if ← orphanedAtStartup then
    log "parent process exited before startup; exiting"
    return
  let parent? ← watchedParentPid
  let info ← ConnectionInfo.load connectionFile
  let notice? ← Engine.initSearchPath
  notice?.forM log
  let zmq ← Zmq.Context.new
  let bind := bindSocket zmq info
  let shell ← bind .router info.shellPort
  let control ← bind .router info.controlPort
  let stdin ← bind .router info.stdinPort
  let heartbeat ← bind .rep info.hbPort
  let iopub ← bind .pub info.iopubPort
  let k : Context := {
    session := ← Session.new info.key
    connection := info
    zmq
    iopub := ← Std.Mutex.new (some iopub)
    shutdown := ← IO.mkRef none
    executionCount := ← IO.mkRef 0
    currentCancel := ← IO.mkRef none
    abortQueued := ← IO.mkRef false
    digests := ← Std.Mutex.new {}
    engine := ← IO.mkRef {}
    notices := ← IO.mkRef notice?.toArray
    abandonedSpeculation := ← IO.mkRef none }
  k.publishStatus none "starting"
  let hbTask ← spawnOwning k heartbeat (serveHeartbeat k heartbeat parent?)
  let controlTask ← spawnOwning k control (serveChannel k "control" controlHandlers control)
  try
    serveChannel k "shell" shellHandlers shell (abortsQueued := true)
  finally
    k.requestShutdown .stop
    for t in [hbTask, controlTask] do
      if let .error e ← IO.wait t then log s!"thread failed: {e}"
    for s in [shell, stdin] do s.close
    k.closeIopub
    zmq.term

end Leanpyter.Kernel
