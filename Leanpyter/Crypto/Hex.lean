/-!
# Hex encoding and constant-time comparison

Helpers shared by the message signing code: lowercase hex encoding of digests
and a comparison whose running time does not depend on where two equal-length
inputs first differ.
-/

namespace Leanpyter.Crypto

/-- Lowercase hexadecimal digits indexed by nibble value. -/
def hexDigits : Array Char := "0123456789abcdef".toList.toArray

/-- The lowercase hex digit for the low four bits of `nibble`. -/
@[inline] def hexDigit (nibble : UInt8) : Char :=
  hexDigits[(nibble &&& 0x0f).toNat]!

/-- Appends the two hex digits of `byte` to `acc`. -/
@[inline] def pushHexByte (acc : String) (byte : UInt8) : String :=
  acc.push (hexDigit (byte >>> 4)) |>.push (hexDigit byte)

/-- Encodes `bytes` as a lowercase hexadecimal string. -/
def toHex (bytes : ByteArray) : String :=
  bytes.foldl pushHexByte ""

/--
Compares two byte arrays in time that depends only on their lengths.

Every byte pair is inspected even after a mismatch is found.
-/
def constEqBytes (a b : ByteArray) : Bool :=
  a.size == b.size && Id.run do
    let mut diff : UInt8 := 0
    for i in [0:a.size] do
      diff := diff ||| (a[i]! ^^^ b[i]!)
    return diff == 0

/--
Compares two strings (e.g. hex signatures) in time that depends only on their
UTF-8 lengths, to avoid leaking the position of the first mismatch.
-/
def constEq (a b : String) : Bool :=
  constEqBytes a.toUTF8 b.toUTF8

end Leanpyter.Crypto
