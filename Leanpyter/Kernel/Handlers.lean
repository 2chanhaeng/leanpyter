import Leanpyter.Kernel.Context
import Leanpyter.Version

/-!
# Request handlers

A handler turns a request into the content of its reply.  Handlers that
produce output publish it on IOPub through the context themselves.
-/

namespace Leanpyter.Kernel

open Lean (Json toJson)
open Leanpyter.Protocol

/-- The reply to send for a request: its message type, content, and metadata. -/
structure Reply where
  msgType : String
  content : Json
  metadata : Json := Json.mkObj []

/-- A request handler.  `none` means no reply is sent. -/
abbrev Handler := Context → Message → IO (Option Reply)

/-- An `ok` reply of the given type with extra content fields. -/
def okReply (msgType : String) (fields : List (String × Json) := []) : Option Reply :=
  some { msgType, content := Json.mkObj (("status", "ok") :: fields) }

/-- Reads a field of the request content, with a default. -/
def contentD [Lean.FromJson α] (msg : Message) (name : String) (dflt : α) : α :=
  (msg.content.getObjValAs? α name).toOption.getD dflt

/-- `language_info` of `kernel_info_reply`. -/
def languageInfo : Json := Json.mkObj [
  ("name", "lean4"),
  ("version", Lean.versionString),
  ("mimetype", "text/x-lean4"),
  ("file_extension", ".lean"),
  ("pygments_lexer", "lean4"),
  ("codemirror_mode", "lean4")]

/-- Answers `kernel_info_request`. -/
def kernelInfo : Handler := fun _ _ =>
  return okReply "kernel_info_reply" [
    ("protocol_version", protocolVersion),
    ("implementation", "leanpyter"),
    ("implementation_version", version),
    ("language_info", languageInfo),
    ("banner", s!"leanpyter {version} (Lean {Lean.versionString})"),
    ("help_links", toJson [Json.mkObj [
      ("text", "Lean documentation"),
      ("url", "https://lean-lang.org/documentation/")]])]

/-- Answers `shutdown_request`, interrupts the running cell, and stops the loops. -/
def shutdown : Handler := fun k msg => do
  let restart := contentD msg "restart" false
  k.requestShutdown (if restart then .restart else .stop)
  if let some tk ← k.currentCancel.get then tk.set
  return okReply "shutdown_reply" [("restart", restart)]

/-- Answers `interrupt_request` by cancelling the running cell, if any. -/
def interrupt : Handler := fun k _ => do
  if let some tk ← k.currentCancel.get then tk.set
  return okReply "interrupt_reply"

/-- Answers `comm_info_request`; the kernel has no comms. -/
def commInfo : Handler := fun _ _ =>
  return okReply "comm_info_reply" [("comms", Json.mkObj [])]

/-- Answers `history_request`; history is not stored by the kernel. -/
def history : Handler := fun _ _ =>
  return okReply "history_reply" [("history", Json.arr #[])]

/-- Increments the execution counter when the request is stored in history. -/
def nextExecutionCount (k : Context) (msg : Message) : IO Nat := do
  let silent := contentD msg "silent" false
  let store := contentD msg "store_history" true
  if store && !silent then k.executionCount.modify (· + 1)
  k.executionCount.get

end Leanpyter.Kernel
