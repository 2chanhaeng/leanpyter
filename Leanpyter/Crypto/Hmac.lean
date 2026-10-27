import Leanpyter.Crypto.Sha256

/-!
# HMAC-SHA256

HMAC as specified in RFC 2104, instantiated with SHA-256.
-/

namespace Leanpyter.Crypto.Hmac

/-- HMAC block size for SHA-256, in bytes. -/
def blockSize : Nat := Sha256.blockSize

/-- Byte XORed into the key to form the inner padding (`ipad`). -/
def innerPad : UInt8 := 0x36

/-- Byte XORed into the key to form the outer padding (`opad`). -/
def outerPad : UInt8 := 0x5c

/--
Brings `key` to exactly `blockSize` bytes: keys longer than a block are hashed
first, and the result is right-padded with zeros.
-/
def normalizeKey (key : ByteArray) : ByteArray :=
  let short := if key.size > blockSize then Sha256.hash key else key
  short ++ ByteArray.mk (Array.replicate (blockSize - short.size) 0)

/-- XORs every byte of `key` with `pad`. -/
def xorPad (key : ByteArray) (pad : UInt8) : ByteArray :=
  ByteArray.mk (key.data.map (· ^^^ pad))

/-- Computes the 32-byte HMAC-SHA256 of `message` under `key` (RFC 2104). -/
def hmacSha256 (key : ByteArray) (message : ByteArray) : ByteArray :=
  let k := normalizeKey key
  let inner := Sha256.hash (xorPad k innerPad ++ message)
  Sha256.hash (xorPad k outerPad ++ inner)

end Leanpyter.Crypto.Hmac
