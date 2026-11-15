import Leanpyter.Kernel.Handlers
import Leanpyter.Service.Execute

/-!
# Code execution

Handles `execute_request` on `Service.execute`, with IOPub as its output and
the shell channel as its reply.
-/

namespace Leanpyter.Kernel

open Lean (Json)
open Leanpyter.Protocol
open Leanpyter.Service (CodeOutcome ExecuteRequest Frontend)

/-- The frontend of a request: streams go to IOPub on its behalf. -/
def frontendFor (k : Context) (msg : Message) : Frontend where
  stream name text := k.publish msg "stream" (Json.mkObj [("name", name), ("text", text)])
  shouldAbandon := k.shuttingDown

/-- Builds the execute reply, publishing an `error` output when needed. -/
def finishExecution (k : Context) (msg : Message) (silent : Bool) (count : Nat)
    (outcome : CodeOutcome) : IO (Option Reply) := do
  if let some (ename, evalue, traceback) := outcome.failure then
    unless silent do
      k.publish msg "error" (Json.mkObj (Service.errorFields ename evalue traceback))
  let (content, metadata) := Service.executeReply count outcome
  return some { msgType := "execute_reply", content, metadata }

/-- The reply to an execute request aborted after an earlier failure. -/
def abortedReply : Reply :=
  { msgType := "execute_reply", content := Json.mkObj [("status", "aborted")] }

/--
Answers `execute_request`.  A failed execution with `stop_on_error` (the
default) aborts the execute requests already queued behind it.
-/
def execute : Handler := fun k msg => do
  if ← k.abortQueued.get then return some abortedReply
  let req := ExecuteRequest.ofContent msg.content
  let count ← nextExecutionCount k msg
  let frontend := frontendFor k msg
  unless req.silent do
    k.publish msg "execute_input" (Json.mkObj [("code", req.code), ("execution_count", count)])
    frontend.publish ((← k.notices.modifyGet (·, #[])).map .stderr)
  let outcome ← Service.execute k.notebook frontend req count
  if outcome.failure.isSome && !req.silent && contentD msg "stop_on_error" true then
    k.abortQueued.set true
  finishExecution k msg req.silent count outcome

end Leanpyter.Kernel
