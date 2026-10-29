import Leanpyter.Kernel.Handlers
import Leanpyter.Process

/-!
# Socket loops

Each channel runs its own loop on its own thread.  Loops poll with a short
timeout so they notice a shutdown request made on another channel.
-/

namespace Leanpyter.Kernel

open Lean (Json)
open Leanpyter.Protocol

/-- How long a loop waits for input before rechecking for shutdown. -/
def pollIntervalMs : Nat := 100

/-- The reply type for a request type, e.g. `execute_reply`. -/
def replyType (requestType : String) : String :=
  (requestType.dropSuffix "_request").toString ++ "_reply"

/-- The error reply sent when a handler throws, as the spec requires a reply. -/
def failureReply (msg : Message) (e : IO.Error) : Reply :=
  { msgType := replyType msg.msgType
    content := Json.mkObj [("status", "error"), ("ename", "KernelError"),
      ("evalue", toString e), ("traceback", Json.arr #[])] }

/--
Runs a handler; the reply goes out before the `idle` status.  `beforeReply`
runs between the handler and the reply.
-/
def dispatch (k : Context) (channel : String) (handler : Handler) (sock : Zmq.Socket)
    (msg : Message) (beforeReply : IO Unit := pure ()) : IO Unit :=
  k.whileBusy msg do
    let reply? ← try handler k msg catch e => do
      log s!"{channel}: {msg.msgType} failed: {e}"
      pure (some (failureReply msg e))
    beforeReply
    if let some r := reply? then
      sock.sendMultipart (k.session.encode (← k.session.reply msg r.msgType r.content r.metadata))

/-- Decodes a request, rejects replays, and dispatches it. -/
def handleRequest (k : Context) (channel : String) (handlers : List (String × Handler))
    (sock : Zmq.Socket) (frames : Array ByteArray) (beforeReply : IO Unit := pure ()) :
    IO Unit := do
  match Message.decode k.session.key frames with
  | .error e => log s!"{channel}: dropped message: {e}"
  | .ok msg =>
    if !(← k.recordSignature msg) then
      log s!"{channel}: dropped replayed message {msg.header.msgId}"
    else match handlers.lookup msg.msgType with
      | none => log s!"{channel}: unsupported message type {msg.msgType}"
      | some handler => dispatch k channel handler sock msg beforeReply

/-- Receives the messages already queued on a socket, without waiting for more. -/
partial def receiveQueued (sock : Zmq.Socket) (acc : Array (Array ByteArray) := #[]) :
    IO (Array (Array ByteArray)) := do
  if ← sock.pollIn (some 0) then receiveQueued sock (acc.push (← sock.recvMultipart))
  else return acc

/--
Serves a ROUTER channel until a shutdown is requested.  With
`abortsQueued` (the shell channel), the requests already queued when an
execution fails with `stop_on_error` are handled while `abortQueued` is
set, as ipykernel does, so queued executions are aborted.  The queue is
taken before the failed execution's reply goes out, so requests sent after
that reply run normally.
-/
partial def serveChannel (k : Context) (channel : String)
    (handlers : List (String × Handler)) (sock : Zmq.Socket) (abortsQueued := false) :
    IO Unit := do
  if ← k.shuttingDown then return
  if ← sock.pollIn (some pollIntervalMs) then
    let queued ← IO.mkRef #[]
    let takeQueue := do
      if abortsQueued && (← k.abortQueued.get) then queued.set (← receiveQueued sock)
    handleRequest k channel handlers sock (← sock.recvMultipart) takeQueue
    if abortsQueued && (← k.abortQueued.get) then
      for frames in ← queued.get do
        handleRequest k channel handlers sock frames
      k.abortQueued.set false
  serveChannel k channel handlers sock abortsQueued

/--
Whether the process that started the kernel has gone away: the kernel was
reparented.  `parent? = none` disables the check.
-/
def parentGone (parent? : Option UInt32) : IO Bool :=
  match parent? with
  | some pid => (· != pid) <$> Process.getParentPid
  | none => pure false

/-- How long a kernel whose parent died waits for a clean shutdown. -/
def orphanGraceMs : UInt32 := 2000

/--
Stops a kernel whose parent died: requests a shutdown, interrupts the
running cell, and exits the process if the shell thread does not finish in
time (e.g. a cell stuck in uninterruptible code).
-/
def stopOrphan (k : Context) : IO Unit := do
  log "parent process exited; shutting down"
  k.requestShutdown .stop
  if let some tk ← k.currentCancel.get then tk.set
  IO.sleep orphanGraceMs
  IO.Process.exit 0

/--
Echoes heartbeat pings until a shutdown is requested.  Also stops the
kernel when the parent process dies, so kernels are not orphaned.
-/
partial def serveHeartbeat (k : Context) (sock : Zmq.Socket) (parent? : Option UInt32) :
    IO Unit := do
  if ← k.shuttingDown then return
  if ← parentGone parent? then stopOrphan k
  if ← sock.pollIn (some pollIntervalMs) then
    sock.sendMultipart (← sock.recvMultipart)
  serveHeartbeat k sock parent?

end Leanpyter.Kernel
