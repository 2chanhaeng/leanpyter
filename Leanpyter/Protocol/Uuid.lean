import Leanpyter.Crypto.Hex

/-!
# UUID version 4

Message and session identifiers are random UUIDs in canonical text form.
-/

namespace Leanpyter.Protocol.Uuid

/-- Number of random bytes in a UUID. -/
def byteCount : Nat := 16

/-- Sets the version (4) and RFC 4122 variant bits on 16 random bytes. -/
def stampV4 (bytes : ByteArray) : ByteArray :=
  bytes
    |>.set! 6 ((bytes.get! 6 &&& 0x0f) ||| 0x40)
    |>.set! 8 ((bytes.get! 8 &&& 0x3f) ||| 0x80)

/-- Formats 16 bytes as `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`. -/
def format (bytes : ByteArray) : String :=
  let hex := Crypto.toHex bytes
  let part (start len : Nat) : String := (hex.drop start).take len |>.toString
  s!"{part 0 8}-{part 8 4}-{part 12 4}-{part 16 4}-{part 20 12}"

/-- Generates a random version 4 UUID. -/
def v4 : IO String := do
  return format (stampV4 (← IO.getRandomBytes byteCount.toUSize))

end Leanpyter.Protocol.Uuid
