/-!
# ZeroMQ bindings

Minimal bindings to libzmq through `ffi/zmq_shim.c`.  Handles are raw
pointers carried in `USize`; the wrappers below give them distinct types.
A socket must only be used from the thread that created it, as libzmq
sockets are not thread-safe.
-/

namespace Leanpyter.Zmq

/-- A libzmq context. -/
structure Context where
  raw : USize
  deriving Inhabited

/-- A libzmq socket. -/
structure Socket where
  raw : USize
  deriving Inhabited

/-- The libzmq socket types used by the kernel and its tests. -/
inductive SocketType where
  | pair | pub | sub | req | rep | dealer | router | xpub
  deriving Repr, BEq, Inhabited

/-- The `ZMQ_*` constant of a socket type. -/
def SocketType.code : SocketType → UInt32
  | .pair => 0
  | .pub => 1
  | .sub => 2
  | .req => 3
  | .rep => 4
  | .dealer => 5
  | .router => 6
  | .xpub => 9

/-- `ZMQ_LINGER` socket option. -/
def optLinger : UInt32 := 17

/-- The poll timeout that waits forever (`-1` as a 32-bit value). -/
private def infiniteTimeout : UInt32 := 0xFFFFFFFF

namespace Raw

@[extern "leanpyter_zmq_ctx_new"]
opaque ctxNew : IO USize

@[extern "leanpyter_zmq_ctx_term"]
opaque ctxTerm (ctx : USize) : IO Unit

@[extern "leanpyter_zmq_socket"]
opaque socket (ctx : USize) (type : UInt32) : IO USize

@[extern "leanpyter_zmq_close"]
opaque close (sock : USize) : IO Unit

@[extern "leanpyter_zmq_setsockopt_int"]
opaque setOptInt (sock : USize) (option value : UInt32) : IO Unit

@[extern "leanpyter_zmq_bind"]
opaque bind (sock : USize) (endpoint : @& String) : IO Unit

@[extern "leanpyter_zmq_connect"]
opaque connect (sock : USize) (endpoint : @& String) : IO Unit

@[extern "leanpyter_zmq_last_endpoint"]
opaque lastEndpoint (sock : USize) : IO String

@[extern "leanpyter_zmq_send"]
opaque send (sock : USize) (data : @& ByteArray) (more : Bool) : IO Unit

@[extern "leanpyter_zmq_recv"]
opaque recv (sock : USize) : IO ByteArray

@[extern "leanpyter_zmq_rcvmore"]
opaque rcvMore (sock : USize) : IO Bool

@[extern "leanpyter_zmq_poll_in"]
opaque pollIn (sock : USize) (timeout : UInt32) : IO Bool

@[extern "leanpyter_zmq_version"]
opaque version : IO String

end Raw

/-- The version of the linked libzmq, e.g. `"4.3.5"`. -/
def version : IO String := Raw.version

/-- Creates a new context. -/
def Context.new : IO Context := Context.mk <$> Raw.ctxNew

/-- Terminates a context.  Blocks until all its sockets are closed. -/
def Context.term (ctx : Context) : IO Unit := Raw.ctxTerm ctx.raw

/-- Opens a socket of the given type. -/
def Context.socket (ctx : Context) (type : SocketType) : IO Socket :=
  Socket.mk <$> Raw.socket ctx.raw type.code

/-- Closes a socket. -/
def Socket.close (s : Socket) : IO Unit := Raw.close s.raw

/-- The largest value libzmq accepts for millisecond `int` options. -/
def maxMillis : Nat := 0x7FFFFFFF

/--
Sets how long, in milliseconds, pending messages linger after close.
Negative values mean "forever"; large values are clamped.
-/
def Socket.setLinger (s : Socket) (ms : Int) : IO Unit :=
  let v : Int32 := if ms < 0 then -1 else Int32.ofNat (min ms.toNat maxMillis)
  Raw.setOptInt s.raw optLinger v.toUInt32

/-- Binds a socket to an endpoint such as `tcp://127.0.0.1:5555`. -/
def Socket.bind (s : Socket) (endpoint : String) : IO Unit :=
  Raw.bind s.raw endpoint

/-- Connects a socket to an endpoint. -/
def Socket.connect (s : Socket) (endpoint : String) : IO Unit :=
  Raw.connect s.raw endpoint

/-- The endpoint the socket was last bound to, with the actual port. -/
def Socket.lastEndpoint (s : Socket) : IO String := Raw.lastEndpoint s.raw

/-- Sends a single frame, optionally flagged as followed by more frames. -/
def Socket.sendFrame (s : Socket) (frame : ByteArray) (more : Bool := false) :
    IO Unit :=
  Raw.send s.raw frame more

/-- Sends a multipart message.  The message must have at least one frame. -/
def Socket.sendMultipart (s : Socket) (frames : Array ByteArray) : IO Unit := do
  if frames.isEmpty then
    throw <| IO.userError "zmq: cannot send a message with no frames"
  let last := frames.size - 1
  for h : i in [0:frames.size] do
    s.sendFrame frames[i] (more := i < last)

/-- Blocks until a single frame arrives. -/
def Socket.recvFrame (s : Socket) : IO ByteArray := Raw.recv s.raw

/-- Blocks until a whole multipart message arrives. -/
partial def Socket.recvMultipart (s : Socket) : IO (Array ByteArray) :=
  go #[]
where
  go (acc : Array ByteArray) : IO (Array ByteArray) := do
    let acc := acc.push (← s.recvFrame)
    if ← Raw.rcvMore s.raw then go acc else pure acc

/--
Waits until the socket has a message to read.  Returns `false` on timeout.
A `none` timeout waits forever.
-/
def Socket.pollIn (s : Socket) (timeoutMs : Option Nat := none) : IO Bool :=
  Raw.pollIn s.raw <| timeoutMs.elim infiniteTimeout (UInt32.ofNat <| min · maxMillis)

end Leanpyter.Zmq
