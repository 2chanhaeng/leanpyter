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

/-- Runs a handler; the reply goes out before the `idle` status. -/
def dispatch (k : Context) (channel : String) (handler : Handler) (sock : Zmq.Socket)
    (msg : Message) : IO Unit :=
  k.whileBusy msg do
    let reply? ← try handler k msg catch e => do
      log s!"{channel}: {msg.msgType} failed: {e}"
      pure (some (failureReply msg e))
    if let some r := reply? then
      sock.sendMultipart (k.session.encode (← k.session.reply msg r.msgType r.content))

/-- Decodes a request, rejects replays, and dispatches it. -/
def handleRequest (k : Context) (channel : String) (handlers : List (String × Handler))
    (sock : Zmq.Socket) (frames : Array ByteArray) : IO Unit := do
  match Message.decode k.session.key frames with
  | .error e => log s!"{channel}: dropped message: {e}"
  | .ok msg =>
    if !(← k.recordSignature msg) then
      log s!"{channel}: dropped replayed message {msg.header.msgId}"
    else match handlers.lookup msg.msgType with
      | none => log s!"{channel}: unsupported message type {msg.msgType}"
      | some handler => dispatch k channel handler sock msg

/-- Serves a ROUTER channel until a shutdown is requested. -/
partial def serveChannel (k : Context) (channel : String)
    (handlers : List (String × Handler)) (sock : Zmq.Socket) : IO Unit := do
  if ← k.shuttingDown then return
  if ← sock.pollIn (some pollIntervalMs) then
    handleRequest k channel handlers sock (← sock.recvMultipart)
  serveChannel k channel handlers sock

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
