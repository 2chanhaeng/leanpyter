import Leanpyter.Zmq
import Tests.Harness

/-!
# Tests for the ZeroMQ bindings
-/

namespace Tests.Zmq

open Leanpyter.Zmq

/-- The frames used by the round-trip test, including an empty frame. -/
def sampleFrames : Array ByteArray :=
  #["hello".toUTF8, ByteArray.empty, ⟨#[0, 1, 2, 255]⟩]

/-- Sends a multipart request over REQ/REP and echoes it back. -/
def roundTrip : IO (Array String) := do
  let ctx ← Context.new
  let rep ← ctx.socket .rep
  let req ← ctx.socket .req
  rep.setLinger 0
  req.setLinger 0
  rep.bind "tcp://127.0.0.1:*"
  let endpoint ← rep.lastEndpoint
  req.connect endpoint
  req.sendMultipart sampleFrames
  unless ← rep.pollIn (some 5000) do
    return #["REP socket was not readable"]
  let received ← rep.recvMultipart
  rep.sendMultipart received
  let echoed ← req.recvMultipart
  let idle ← rep.pollIn (some 0)
  req.close
  rep.close
  ctx.term
  let toLists := fun (frames : Array ByteArray) => frames.map (·.toList)
  return check (endpoint.startsWith "tcp://127.0.0.1:") s!"unexpected endpoint {endpoint}"
    ++ checkEq "received" (toLists received) (toLists sampleFrames)
    ++ checkEq "echoed" (toLists echoed) (toLists sampleFrames)
    ++ check (!idle) "REP socket reported spurious input"

/-- Errors from libzmq surface as `IO` exceptions. -/
def bindError : IO (Array String) := do
  let ctx ← Context.new
  let s ← ctx.socket .rep
  let failed ← try s.bind "bogus://nowhere"; pure false catch _ => pure true
  s.close
  ctx.term
  return check failed "binding an invalid endpoint did not fail"

/-- Sending an empty multipart message is rejected. -/
def emptyMessage : IO (Array String) := do
  let ctx ← Context.new
  let s ← ctx.socket .pub
  let failed ← try s.sendMultipart #[]; pure false catch _ => pure true
  s.close
  ctx.term
  return check failed "sending zero frames did not fail"

/-- The linked libzmq reports a 4.x version. -/
def linkedVersion : IO (Array String) := do
  let v ← version
  return check (v.startsWith "4.") s!"unexpected libzmq version {v}"

/-- All ZeroMQ binding tests. -/
def suite : Suite where
  name := "zmq"
  run := do
    return (← linkedVersion) ++ (← roundTrip) ++ (← bindError) ++ (← emptyMessage)

end Tests.Zmq
