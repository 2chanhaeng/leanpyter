import Leanpyter.Crypto.Sha256
import Leanpyter.Crypto.Hmac
import Leanpyter.Crypto.Hex
import Tests.Harness

/-!
# Crypto tests

SHA-256 vectors from FIPS 180-2 / RFC 6234 and HMAC-SHA256 vectors from
RFC 4231, plus a cross-check against Python's `hmac` module.
-/

namespace Tests.Crypto

open Leanpyter.Crypto

/-- A named test vector: the computed hex digest and the expected one. -/
structure Case where
  name : String
  actual : String
  expected : String

/-- UTF-8 bytes of an ASCII test input. -/
def ascii (s : String) : ByteArray := s.toUTF8

/-- `n` copies of `byte`. -/
def repeatByte (byte : UInt8) (n : Nat) : ByteArray :=
  ByteArray.mk (Array.replicate n byte)

/-- The bytes `0x01, 0x02, …, n`. -/
def countingBytes (n : Nat) : ByteArray :=
  ByteArray.mk ((Array.range n).map (·.succ.toUInt8))

/-- Builds a SHA-256 case from an input and its expected hex digest. -/
def shaCase (name : String) (input : ByteArray) (expected : String) : Case :=
  { name := s!"SHA-256 {name}", actual := toHex (Sha256.hash input), expected }

/-- Builds an HMAC-SHA256 case, comparing only the first `hexLen` hex digits. -/
def hmacCase (name : String) (key message : ByteArray) (expected : String)
    (hexLen : Nat := 64) : Case :=
  { name := s!"HMAC-SHA256 {name}"
    actual := String.ofList ((toHex (Hmac.hmacSha256 key message)).toList.take hexLen)
    expected }

/-- The 448-bit two-block message from FIPS 180-2 Appendix B.2. -/
def twoBlockMessage : String :=
  "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"

/-- SHA-256 vectors that run quickly. -/
def shaCases : Array Case := #[
  shaCase "empty" ByteArray.empty
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  shaCase "abc" (ascii "abc")
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  shaCase "448-bit" (ascii twoBlockMessage)
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"]

/-- Key shared by RFC 4231 test cases 6 and 7 (131 bytes of `0xaa`). -/
def longKey : ByteArray := repeatByte 0xaa 131

/-- HMAC-SHA256 test cases 1–7 from RFC 4231 §4. -/
def rfc4231Cases : Array Case := #[
  hmacCase "RFC 4231 case 1" (repeatByte 0x0b 20) (ascii "Hi There")
    "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
  hmacCase "RFC 4231 case 2" (ascii "Jefe") (ascii "what do ya want for nothing?")
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  hmacCase "RFC 4231 case 3" (repeatByte 0xaa 20) (repeatByte 0xdd 50)
    "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe",
  hmacCase "RFC 4231 case 4" (countingBytes 25) (repeatByte 0xcd 50)
    "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b",
  hmacCase "RFC 4231 case 5 (128-bit)" (repeatByte 0x0c 20)
    (ascii "Test With Truncation") "a3b6167473100ee06e0c796c2955552b" 32,
  hmacCase "RFC 4231 case 6" longKey
    (ascii "Test Using Larger Than Block-Size Key - Hash Key First")
    "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
  hmacCase "RFC 4231 case 7" longKey
    (ascii ("This is a test using a larger than block-size key and a larger " ++
      "than block-size data. The key needs to be hashed before being used " ++
      "by the HMAC algorithm."))
    "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"]

/--
Cross-check against CPython:
`hmac.new(b"key", b"The quick brown fox jumps over the lazy dog",
hashlib.sha256).hexdigest()`.
-/
def pythonCase : Case :=
  hmacCase "Python cross-check" (ascii "key")
    (ascii "The quick brown fox jumps over the lazy dog")
    "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"

/-- Checks for the constant-time string comparison. -/
def constEqCases : Array Case := #[
  { name := "constEq equal", actual := toString (constEq "abc" "abc"), expected := "true" },
  { name := "constEq differ", actual := toString (constEq "abc" "abd"), expected := "false" },
  { name := "constEq length", actual := toString (constEq "abc" "ab"), expected := "false" },
  { name := "toHex", actual := toHex (countingBytes 16 |>.push 0xff),
    expected := "0102030405060708090a0b0c0d0e0f10ff" }]

/-- The failure message for `c`, if its digest does not match. -/
def check (c : Case) : Option String :=
  if c.actual == c.expected then none
  else some s!"{c.name}: expected {c.expected}, got {c.actual}"

/-- Length of the long SHA-256 vector from FIPS 180-2 Appendix B.3. -/
def millionA : Nat := 1000000

/--
Hashes `count` bytes of `'a'` inside `IO`, returning the hex digest and the
elapsed milliseconds. `count` is a parameter so the hash is not hoisted into a
closed term evaluated at initialization.
-/
@[noinline] def timedRepeatedA (count : Nat) : IO (String × Nat) := do
  let start ← IO.monoMsNow
  let digest ← IO.lazyPure fun _ => toHex (Sha256.hash (repeatByte 'a'.toUInt8 count))
  let elapsed := (← IO.monoMsNow) - start
  return (digest, elapsed)

/-- The one-million-`'a'` SHA-256 case; prints how long the hash took. -/
def millionACase : IO Case := do
  let (digest, elapsed) ← timedRepeatedA millionA
  IO.println s!"SHA-256 of one million 'a': {elapsed} ms"
  return { name := "SHA-256 one million 'a'", actual := digest
           expected := "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0" }

/-- Runs all crypto tests and returns the failure messages (empty on success). -/
def run : IO (Array String) := do
  let slow ← millionACase
  let cases := shaCases ++ rfc4231Cases ++ #[pythonCase, slow] ++ constEqCases
  return cases.filterMap check

/-- All cryptography tests. -/
def suite : Suite where
  name := "crypto"
  run := run

end Tests.Crypto
