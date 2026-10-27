import Leanpyter.Protocol.Connection
import Leanpyter.Protocol.Message
import Tests.Harness

/-!
# Tests for the wire protocol helpers
-/

namespace Tests.Protocol

open Lean (Json toJson)
open Leanpyter.Protocol

/-- Nanoseconds per second, as used by the epoch conversions. -/
def sec : Int := 1_000_000_000

/-- Epoch conversions at the epoch, a leap day, before 1970, and far ahead. -/
def timeChecks : Array String :=
  let iso (n : Int) := (Time.ofEpochNanos n).toIso8601
  checkEq "epoch" (iso 0) "1970-01-01T00:00:00.000000Z"
    ++ checkEq "leap day" (iso (951_782_400 * sec + 123_456_789)) "2000-02-29T00:00:00.123456Z"
    ++ checkEq "before epoch" (iso (-1)) "1969-12-31T23:59:59.999999Z"
    ++ checkEq "2038" (iso (2_147_483_647 * sec)) "2038-01-19T03:14:07.000000Z"
    ++ checkEq "end of 2026" (iso (1_798_761_599 * sec)) "2026-12-31T23:59:59.000000Z"

/-- UUID formatting, version, and variant bits. -/
def uuidChecks : IO (Array String) := do
  let fixed := Uuid.format (Uuid.stampV4 ⟨Array.replicate 16 0xff⟩)
  let random ← Uuid.v4
  let other ← Uuid.v4
  return checkEq "stamped" fixed "ffffffff-ffff-4fff-bfff-ffffffffffff"
    ++ checkEq "length" random.length 36
    ++ check (random.toList[14]? == some '4') s!"version nibble in {random}"
    ++ check (random != other) "two UUIDs collided"

/-- A connection file as written by jupyter_client. -/
def connectionJson : String :=
  "{\"shell_port\": 5001, \"iopub_port\": 5002, \"stdin_port\": 5003, " ++
  "\"control_port\": 5004, \"hb_port\": 5005, \"ip\": \"127.0.0.1\", " ++
  "\"key\": \"secret\", \"transport\": \"tcp\", " ++
  "\"signature_scheme\": \"hmac-sha256\", \"kernel_name\": \"leanpyter\"}"

/-- Connection file parsing and endpoint construction. -/
def connectionChecks : Array String :=
  match ConnectionInfo.parse connectionJson with
  | .error e => #[s!"parse failed: {e}"]
  | .ok info =>
    checkEq "shell endpoint" (info.endpoint info.shellPort) "tcp://127.0.0.1:5001"
      ++ checkEq "key" info.key "secret"
      ++ check (ConnectionInfo.parse "{\"shell_port\": 1}" |>.toOption |>.isNone)
          "missing ports were accepted"
      ++ check ((ConnectionInfo.parse (connectionJson.replace "hmac-sha256" "hmac-md5"))
          |>.toOption |>.isNone) "unsupported scheme was accepted"

/-- A sample request carrying a routing identity and a buffer. -/
def sampleRequest (session : Session) : IO Message := do
  return { identities := #["client-1".toUTF8]
           header := ← session.header "execute_request"
           content := Json.mkObj [("code", "#eval 1 + 1"), ("silent", false)]
           buffers := #[⟨#[1, 2, 3]⟩] }

/-- Signed frames for a message whose content frame is `content`. -/
def withContent (session : Session) (content : String) : Array ByteArray :=
  let json : Array ByteArray := #["{\"msg_id\": \"m\", \"msg_type\": \"t\"}", "{}", "{}", content].map (·.toUTF8)
  #[delimiter, (sign session.key json).toUTF8] ++ json

/-- Replies keep header fields the kernel does not model. -/
def extraHeaderChecks (session : Session) : Array String :=
  let header := "{\"msg_id\": \"m\", \"msg_type\": \"t\", \"subshell_id\": \"s1\"}"
  let json : Array ByteArray := #[header, "{}", "{}", "{}"].map (·.toUTF8)
  let frames := #[delimiter, (sign session.key json).toUTF8] ++ json
  match Message.decode session.key frames with
  | .error e => #[s!"decode with extra header field failed: {e}"]
  | .ok m => checkEq "raw header kept" (m.rawHeader.getObjValAs? String "subshell_id" |>.toOption) (some "s1")

/-- Encoding then decoding preserves a message; tampering is rejected. -/
def wireChecks : IO (Array String) := do
  let session ← Session.new "secret"
  let msg ← sampleRequest session
  let frames := session.encode msg
  let decoded := Message.decode session.key frames
  let tampered := frames.set! (frames.size - 2) "{\"code\": \"evil\"}".toUTF8
  let unsigned := Message.decode ByteArray.empty (msg.encode ByteArray.empty)
  let reply ← session.reply msg "execute_reply" (Json.mkObj [("status", "ok")])
  return match decoded with
    | .error e => #[s!"decode failed: {e}"]
    | .ok m =>
      checkEq "header" m.header msg.header
        ++ checkEq "content" m.content.compress msg.content.compress
        ++ checkEq "identities" (m.identities.map (·.toList)) #["client-1".toUTF8.toList]
        ++ checkEq "buffers" (m.buffers.map (·.toList)) #[[1, 2, 3]]
        ++ checkEq "signature" m.signature (sign session.key msg.jsonFrames)
        ++ check (Message.decode session.key tampered |>.toOption |>.isNone)
            "tampered message was accepted"
        ++ check (unsigned.toOption.isSome) "unsigned message was rejected"
        ++ check (Message.decode session.key #[] |>.toOption |>.isNone)
            "empty frame list was accepted"
        ++ checkEq "reply parent" reply.parentHeader.compress (toJson msg.header).compress
        ++ extraHeaderChecks session
        ++ check (Message.decode session.key (withContent session "[1e5000]") |>.toOption |>.isNone)
            "a huge number was accepted"
        ++ check (Message.decode session.key (withContent session "[1e100000000]") |>.toOption |>.isNone)
            "a huge exponent was accepted"
        ++ check (Message.decode session.key (withContent session s!"[{String.ofList (List.replicate 2000 '7')}]")
            |>.toOption |>.isNone) "a number with 2000 digits was accepted"
        ++ check (Message.decode session.key (withContent session "[\"1e100000000\", true, -0.5E-3]")
            |>.toOption |>.isSome) "digits inside strings or small numbers were rejected"
        ++ check (Message.decode session.key (withContent session "[1.5e300, -2]") |>.toOption |>.isSome)
            "an ordinary number was rejected"
        ++ checkEq "reply routing" (reply.identities.map (·.toList)) #["client-1".toUTF8.toList]

/-- All protocol tests. -/
def suite : Suite where
  name := "protocol"
  run := do
    return timeChecks ++ (← uuidChecks) ++ connectionChecks ++ (← wireChecks)

end Tests.Protocol
