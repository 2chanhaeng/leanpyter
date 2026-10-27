import Leanpyter.Zmq

/-!
# ZeroMQ echo server

Binds a REP socket, prints the bound endpoint on stdout, and echoes every
multipart message back until it receives the single frame `quit`.  Used by
the Python tests to check the bindings against pyzmq.
-/

open Leanpyter.Zmq

/-- The message that stops the server. -/
def quitFrames : Array (List UInt8) := #["quit".toUTF8.toList]

/-- Echoes messages until `quit`, which is also echoed. -/
partial def serve (s : Socket) : IO Unit := do
  let frames ← s.recvMultipart
  s.sendMultipart frames
  unless frames.map (·.toList) == quitFrames do serve s

def main (args : List String) : IO UInt32 := do
  let ctx ← Context.new
  let s ← ctx.socket .rep
  s.setLinger 1000
  s.bind (args.headD "tcp://127.0.0.1:*")
  IO.println (← s.lastEndpoint)
  (← IO.getStdout).flush
  serve s
  s.close
  ctx.term
  return 0
