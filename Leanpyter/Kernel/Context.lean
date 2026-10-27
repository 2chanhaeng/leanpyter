import Std.Sync.Mutex
import Leanpyter.Engine.State
import Leanpyter.Kernel.Log
import Leanpyter.Kernel.Replay
import Leanpyter.Protocol.Connection
import Leanpyter.Protocol.Message
import Leanpyter.Zmq

/-!
# Kernel context

State shared by the shell, control, and heartbeat threads.  The IOPub socket
is guarded by a mutex because several threads publish on it; every other
socket is owned by a single thread.
-/

namespace Leanpyter.Kernel

open Lean (Json)
open Leanpyter.Protocol

/-- What the frontend asked for when it requested a shutdown. -/
inductive ShutdownRequest where
  | stop
  | restart
  deriving BEq, Repr

/-- State shared between the kernel threads. -/
structure Context where
  session : Session
  connection : ConnectionInfo
  zmq : Zmq.Context
  /-- `none` once closed: a cell thread abandoned at shutdown may still publish. -/
  iopub : Std.Mutex (Option Zmq.Socket)
  /-- Set once a shutdown has been requested; the loops then wind down. -/
  shutdown : IO.Ref (Option ShutdownRequest)
  /-- Number of executions stored in history so far. -/
  executionCount : IO.Ref Nat
  /-- Cancellation token of the cell currently running, if any. -/
  currentCancel : IO.Ref (Option IO.CancelToken)
  /--
  Set by an execution that failed with `stop_on_error`: the execute requests
  already queued on the shell channel are then aborted.
  -/
  abortQueued : IO.Ref Bool
  /-- Signatures of recent requests on any channel, to reject replays. -/
  digests : Std.Mutex DigestHistory
  /-- Lean state carried between cells; only the shell thread uses it. -/
  engine : IO.Ref Engine.State
  /-- Startup notices shown on stderr by the next execution. -/
  notices : IO.Ref (Array String)
  /--
  Speculation (inspection or completion) the shell thread gave up on while it
  kept running.  No new speculation starts until it ends, so code that ignores
  cancellation occupies at most one thread.
  -/
  abandonedSpeculation : IO.Ref (Option (Task Unit))

/-- Whether a shutdown has been requested. -/
def Context.shuttingDown (k : Context) : IO Bool :=
  Option.isSome <$> k.shutdown.get

/-- Records a shutdown request. -/
def Context.requestShutdown (k : Context) (req : ShutdownRequest) : IO Unit :=
  k.shutdown.set (some req)

/-- Publishes a message on IOPub on behalf of `parent`. -/
def Context.publish (k : Context) (parent : Option Message) (msgType : String)
    (content : Json) : IO Unit := do
  let frames := k.session.encode (← k.session.broadcast parent msgType content)
  k.iopub.atomically do
    if let some sock ← get then sock.sendMultipart frames

/-- Closes the IOPub socket; later publications are dropped. -/
def Context.closeIopub (k : Context) : IO Unit :=
  k.iopub.atomically do
    if let some sock ← get then sock.close
    set (none : Option Zmq.Socket)

/-- Publishes an IOPub `status` message. -/
def Context.publishStatus (k : Context) (parent : Option Message) (state : String) :
    IO Unit :=
  k.publish parent "status" (Json.mkObj [("execution_state", state)])

/-- Runs `act` between `busy` and `idle` status messages for `parent`. -/
def Context.whileBusy (k : Context) (parent : Message) (act : IO α) : IO α := do
  k.publishStatus parent "busy"
  try act finally k.publishStatus parent "idle"

/-- Records a request's signature; `false` means it is a replay. -/
def Context.recordSignature (k : Context) (msg : Message) : IO Bool :=
  k.digests.atomically do
    let (fresh, h) := (← get).record msg.signature
    set h
    return fresh

end Leanpyter.Kernel
