import Lean.Data.Json
import Leanpyter.Crypto.Hex
import Leanpyter.Crypto.Hmac
import Leanpyter.Protocol.Time
import Leanpyter.Protocol.Uuid

/-!
# Jupyter wire messages

A message travels as ZeroMQ frames:

1. zero or more routing identities,
2. the delimiter `<IDS|MSG>`,
3. the HMAC-SHA256 hex signature,
4. header, parent header, metadata, and content as JSON,
5. zero or more binary buffers.

The signature covers the four JSON frames in order.  An empty key disables
signing.

Lean's `Json` does not distinguish integers from floats, so a float such as
`1.0` that is decoded and re-encoded comes back as `1`.  The kernel only
re-encodes parent headers, whose values are strings in practice.  Huge
numbers are rejected while decoding: Lean's parser multiplies positive
exponents into the mantissa and both parsing and printing take time
quadratic in the number of digits, so they are screened in the raw text
before parsing (`numberTokensAreSmall`) and again after (`numbersAreSmall`).
-/

namespace Leanpyter.Protocol

open Lean (Json ToJson FromJson toJson fromJson?)

/-- Protocol version announced in headers and `kernel_info_reply`. -/
def protocolVersion : String := "5.3"

/-- The frame separating routing identities from the message. -/
def delimiter : ByteArray := "<IDS|MSG>".toUTF8

/-- A message header. -/
structure Header where
  msgId : String
  session : String
  username : String
  date : String
  msgType : String
  version : String
  deriving Repr, BEq, Inhabited

instance : ToJson Header where
  toJson h := Json.mkObj [
    ("msg_id", h.msgId), ("session", h.session), ("username", h.username),
    ("date", h.date), ("msg_type", h.msgType), ("version", h.version)]

/-- Reads a string field of a header, with a default for optional ones. -/
private def strD (j : Json) (name dflt : String) : String :=
  (j.getObjValAs? String name).toOption.getD dflt

instance : FromJson Header where
  fromJson? j := do
    let msgId ← j.getObjValAs? String "msg_id"
    let msgType ← j.getObjValAs? String "msg_type"
    return { msgId, msgType
             session := strD j "session" ""
             username := strD j "username" ""
             date := strD j "date" ""
             version := strD j "version" protocolVersion }

/--
Bound on the bit size of a parsed number's mantissa and on its decimal
exponent.  Since positive exponents are folded into the mantissa, this
accepts magnitudes below about `1e1233`, which covers every double.
-/
def maxNumberBits : Nat := 4096

/-- Bound on the digits before the exponent of a number token. -/
def maxNumberDigits : Nat := 1024

/-- Bound on the digits of a number token's exponent. -/
def maxExponentDigits : Nat := 4

/-- State of the scan for oversized number tokens. -/
private structure NumberScan where
  inString : Bool := false
  escaped : Bool := false
  inNumber : Bool := false
  inExponent : Bool := false
  digits : Nat := 0
  exponentDigits : Nat := 0
  ok : Bool := true

/-- Ends the current number token, if any. -/
private def NumberScan.endNumber (s : NumberScan) : NumberScan :=
  { s with inNumber := false, inExponent := false, digits := 0, exponentDigits := 0 }

/-- Advances the scan by one character. -/
private def NumberScan.step (s : NumberScan) (c : Char) : NumberScan :=
  if !s.ok then s
  else if s.inString then
    if s.escaped then { s with escaped := false }
    else if c == '\\' then { s with escaped := true }
    else if c == '"' then { s with inString := false }
    else s
  else if c == '"' then { s.endNumber with inString := true }
  else if c.isDigit then
    let s := if s.inExponent then { s with exponentDigits := s.exponentDigits + 1 }
      else { s with inNumber := true, digits := s.digits + 1 }
    { s with ok := s.digits ≤ maxNumberDigits && s.exponentDigits ≤ maxExponentDigits }
  else if (c == 'e' || c == 'E') && s.inNumber then { s with inExponent := true }
  else if c == '-' || c == '+' || c == '.' then { s with inNumber := true }
  else s.endNumber

/-- Whether every number token in JSON text is short enough to parse. -/
def numberTokensAreSmall (text : String) : Bool :=
  (text.foldl NumberScan.step {}).ok

/-- Whether a number is within the size bounds. -/
def numberIsSmall (n : Lean.JsonNumber) : Bool :=
  n.mantissa.natAbs.log2 ≤ maxNumberBits && n.exponent ≤ maxNumberBits

/-- Whether every number inside a JSON value is within the size bounds. -/
partial def numbersAreSmall : Json → Bool
  | .num n => numberIsSmall n
  | .arr elems => elems.all numbersAreSmall
  | .obj kvs => kvs.all fun _ v => numbersAreSmall v
  | _ => true

/-- A decoded Jupyter message. -/
structure Message where
  /-- Routing identities that precede the delimiter. -/
  identities : Array ByteArray := #[]
  header : Header
  /--
  The header as received, including fields `Header` does not model (e.g.
  `subshell_id`).  Replies copy it into their parent header; it is
  re-serialized, so key order and number formatting may differ.
  -/
  rawHeader : Json := toJson header
  /-- The header of the message this one answers, or `{}`. -/
  parentHeader : Json := Json.mkObj []
  metadata : Json := Json.mkObj []
  content : Json := Json.mkObj []
  buffers : Array ByteArray := #[]
  /-- The signature the message arrived with; empty for outgoing messages. -/
  signature : String := ""
  deriving Inhabited

/-- The message type, e.g. `execute_request`. -/
def Message.msgType (m : Message) : String := m.header.msgType

/-- The four JSON frames covered by the signature. -/
def Message.jsonFrames (m : Message) : Array ByteArray :=
  #[toJson m.header, m.parentHeader, m.metadata, m.content].map (·.compress.toUTF8)

/-- Concatenates frames into one byte array. -/
def concatFrames (frames : Array ByteArray) : ByteArray :=
  frames.foldl (· ++ ·) ByteArray.empty

/-- Signs the JSON frames; the signature is empty when the key is empty. -/
def sign (key : ByteArray) (jsonFrames : Array ByteArray) : String :=
  if key.isEmpty then ""
  else Crypto.toHex (Crypto.Hmac.hmacSha256 key (concatFrames jsonFrames))

/-- Serializes a message into signed wire frames. -/
def Message.encode (key : ByteArray) (m : Message) : Array ByteArray :=
  let json := m.jsonFrames
  m.identities ++ #[delimiter, (sign key json).toUTF8] ++ json ++ m.buffers

/-- Decodes a JSON frame, naming the frame in errors. -/
private def parseFrame (name : String) (frame : ByteArray) : Except String Json := do
  let some text := String.fromUTF8? frame | throw s!"{name}: invalid UTF-8"
  unless numberTokensAreSmall text do throw s!"{name}: number too large"
  let json ← (Json.parse text).mapError (s!"{name}: " ++ ·)
  unless numbersAreSmall json do throw s!"{name}: number too large"
  return json

/-- Parses and verifies wire frames received from a frontend. -/
def Message.decode (key : ByteArray) (frames : Array ByteArray) : Except String Message := do
  let some i := frames.findIdx? (·.toList == delimiter.toList)
    | throw "missing <IDS|MSG> delimiter"
  unless frames.size ≥ i + 6 do
    throw s!"expected at least 5 frames after the delimiter, got {frames.size - i - 1}"
  let signature := String.fromUTF8? frames[i + 1]! |>.getD ""
  let json := frames.extract (i + 2) (i + 6)
  unless key.isEmpty || Crypto.constEq signature (sign key json) do
    throw "invalid signature"
  let rawHeader ← parseFrame "header" json[0]!
  return {
    identities := frames.extract 0 i
    header := ← fromJson? rawHeader
    rawHeader
    parentHeader := ← parseFrame "parent_header" json[1]!
    metadata := ← parseFrame "metadata" json[2]!
    content := ← parseFrame "content" json[3]!
    buffers := frames.extract (i + 6) frames.size
    signature
  }

/-- Identity of the kernel's side of a session. -/
structure Session where
  /-- Session identifier sent in every header. -/
  id : String
  /-- The HMAC key from the connection file. -/
  key : ByteArray
  username : String := "kernel"

/-- Creates a session with a fresh random identifier. -/
def Session.new (key : String) : IO Session := do
  return { id := ← Uuid.v4, key := key.toUTF8 }

/-- Builds a header for a new message of the given type. -/
def Session.header (s : Session) (msgType : String) : IO Header := do
  return { msgId := ← Uuid.v4, session := s.id, username := s.username
           date := ← Time.nowIso8601, msgType, version := protocolVersion }

/--
Builds a message answering `parent`: its parent header is the parent's
header and it is routed back to the parent's identities.
-/
def Session.reply (s : Session) (parent : Message) (msgType : String) (content : Json)
    (metadata : Json := Json.mkObj []) : IO Message := do
  return { identities := parent.identities
           header := ← s.header msgType
           parentHeader := parent.rawHeader
           metadata, content }

/--
Builds an IOPub broadcast caused by `parent`.  The topic frame lets
subscribers filter by message type.
-/
def Session.broadcast (s : Session) (parent : Option Message) (msgType : String)
    (content : Json) : IO Message := do
  return { identities := #[s!"kernel.{s.id}.{msgType}".toUTF8]
           header := ← s.header msgType
           parentHeader := parent.elim (Json.mkObj []) (·.rawHeader)
           content }

/-- Encodes a message with the session's key. -/
def Session.encode (s : Session) (m : Message) : Array ByteArray := m.encode s.key

end Leanpyter.Protocol
