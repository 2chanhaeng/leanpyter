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

/-- The reply to send for a request: its message type and content. -/
structure Reply where
  msgType : String
  content : Json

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

/-- Answers `is_complete_request` until a Lean-aware check exists. -/
def isComplete : Handler := fun _ _ =>
  return some { msgType := "is_complete_reply", content := Json.mkObj [("status", "unknown")] }

/-- Answers `complete_request` with no matches. -/
def complete : Handler := fun _ msg => do
  let cursor : Nat := contentD msg "cursor_pos" 0
  return okReply "complete_reply" [
    ("matches", Json.arr #[]), ("cursor_start", cursor), ("cursor_end", cursor),
    ("metadata", Json.mkObj [])]

/-- Answers `inspect_request` with nothing found. -/
def inspect : Handler := fun _ _ =>
  return okReply "inspect_reply" [
    ("found", false), ("data", Json.mkObj []), ("metadata", Json.mkObj [])]

/-- Increments the execution counter when the request is stored in history. -/
def nextExecutionCount (k : Context) (msg : Message) : IO Nat := do
  let silent := contentD msg "silent" false
  let store := contentD msg "store_history" true
  if store && !silent then k.executionCount.modify (· + 1)
  k.executionCount.get

/-- Answers `execute_request` without running anything (placeholder). -/
def execute : Handler := fun k msg => do
  let count ← nextExecutionCount k msg
  unless contentD msg "silent" false do
    k.publish msg "execute_input"
      (Json.mkObj [("code", contentD msg "code" ""), ("execution_count", count)])
  return okReply "execute_reply" [
    ("execution_count", count), ("payload", Json.arr #[]),
    ("user_expressions", Json.mkObj [])]

/-- Handlers for the shell channel. -/
def shellHandlers : List (String × Handler) := [
  ("kernel_info_request", kernelInfo),
  ("execute_request", execute),
  ("is_complete_request", isComplete),
  ("complete_request", complete),
  ("inspect_request", inspect),
  ("history_request", history),
  ("comm_info_request", commInfo),
  ("shutdown_request", shutdown)]

/-- Handlers for the control channel. -/
def controlHandlers : List (String × Handler) := [
  ("kernel_info_request", kernelInfo),
  ("shutdown_request", shutdown),
  ("interrupt_request", interrupt)]

end Leanpyter.Kernel
