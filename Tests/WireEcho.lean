import Leanpyter.Protocol.Message
import Leanpyter.Zmq

/-!
# Signed message echo server

Usage: `wire-echo <key>`.  Binds a ROUTER socket, prints its endpoint, and
answers every valid request `<type>_request` with `<type>_reply` whose content
is `{"echo": <request content>}`.  Invalid messages are reported on stderr and
dropped.  A `shutdown_request` is answered and stops the server.  Used by the
Python tests to check interoperability with `jupyter_client.session.Session`.
-/

open Lean (Json)
open Leanpyter.Protocol Leanpyter.Zmq

/-- The reply type for a request type. -/
def replyType (requestType : String) : String :=
  (requestType.dropSuffix "_request").toString ++ "_reply"

/-- Answers messages until a `shutdown_request` arrives. -/
partial def serve (session : Session) (sock : Socket) : IO Unit := do
  match Message.decode session.key (← sock.recvMultipart) with
  | .error e =>
    IO.eprintln s!"dropped: {e}"
    serve session sock
  | .ok msg =>
    let content := Json.mkObj [("echo", msg.content)]
    let reply ← session.reply msg (replyType msg.msgType) content
    sock.sendMultipart (session.encode reply)
    unless msg.msgType == "shutdown_request" do serve session sock

def main (args : List String) : IO UInt32 := do
  let session ← Session.new (args.headD "")
  let ctx ← Context.new
  let sock ← ctx.socket .router
  sock.setLinger 1000
  sock.bind "tcp://127.0.0.1:*"
  IO.println (← sock.lastEndpoint)
  (← IO.getStdout).flush
  serve session sock
  sock.close
  ctx.term
  return 0
