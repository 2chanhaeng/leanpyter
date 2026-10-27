/-!
# SHA-256

A pure Lean implementation of SHA-256 as specified in FIPS 180-4.

Full 64-byte blocks are compressed directly from the input buffer; only the
final partial block is copied into a padded tail of at most 128 bytes.
-/

namespace Leanpyter.Crypto.Sha256

/-- Size of one SHA-256 message block in bytes. -/
def blockSize : Nat := 64

/-- Size of a SHA-256 digest in bytes. -/
def digestSize : Nat := 32

/-- Number of bytes used to encode the message bit length in the padding. -/
def lengthFieldSize : Nat := 8

/-- Number of rounds performed by the compression function. -/
def roundCount : Nat := 64

/-- Byte that starts the padding (a single `1` bit followed by zeros). -/
def paddingMarker : UInt8 := 0x80

/-- Round constants `K₀ … K₆₃` (FIPS 180-4 §4.2.2). -/
def roundConstants : Array UInt32 := #[
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]

/-- Initial hash value `H⁽⁰⁾` (FIPS 180-4 §5.3.3). -/
def initialState : Array UInt32 := #[
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]

/-- Rotates a 32-bit word right by `n` bits (`0 < n < 32`). -/
@[inline] def rotr (x : UInt32) (n : UInt32) : UInt32 :=
  (x >>> n) ||| (x <<< (32 - n))

/-- The `Ch` function: chooses bits of `f` or `g` depending on `e`. -/
@[inline] def ch (e f g : UInt32) : UInt32 :=
  (e &&& f) ^^^ (~~~e &&& g)

/-- The `Maj` function: bitwise majority of its three arguments. -/
@[inline] def maj (a b c : UInt32) : UInt32 :=
  (a &&& b) ^^^ (a &&& c) ^^^ (b &&& c)

/-- The `Σ₀` function applied to the working variable `a`. -/
@[inline] def bigSigma0 (x : UInt32) : UInt32 :=
  rotr x 2 ^^^ rotr x 13 ^^^ rotr x 22

/-- The `Σ₁` function applied to the working variable `e`. -/
@[inline] def bigSigma1 (x : UInt32) : UInt32 :=
  rotr x 6 ^^^ rotr x 11 ^^^ rotr x 25

/-- The `σ₀` function used by the message schedule. -/
@[inline] def smallSigma0 (x : UInt32) : UInt32 :=
  rotr x 7 ^^^ rotr x 18 ^^^ (x >>> 3)

/-- The `σ₁` function used by the message schedule. -/
@[inline] def smallSigma1 (x : UInt32) : UInt32 :=
  rotr x 17 ^^^ rotr x 19 ^^^ (x >>> 10)

/-- Reads a big-endian 32-bit word starting at `offset`. -/
@[inline] def readWordBE (bytes : ByteArray) (offset : Nat) : UInt32 :=
  (bytes[offset]!.toUInt32 <<< 24) |||
  (bytes[offset + 1]!.toUInt32 <<< 16) |||
  (bytes[offset + 2]!.toUInt32 <<< 8) |||
  bytes[offset + 3]!.toUInt32

/-- Appends the big-endian encoding of a 32-bit word to `out`. -/
@[inline] def pushWordBE (out : ByteArray) (w : UInt32) : ByteArray :=
  out |>.push (w >>> 24).toUInt8 |>.push (w >>> 16).toUInt8
    |>.push (w >>> 8).toUInt8 |>.push w.toUInt8

/-- Expands the block at `offset` into the 64-word message schedule `W`. -/
def messageSchedule (bytes : ByteArray) (offset : Nat) : Array UInt32 := Id.run do
  let mut w : Array UInt32 := Array.mkEmpty roundCount
  for i in [0:16] do
    w := w.push (readWordBE bytes (offset + 4 * i))
  for i in [16:roundCount] do
    w := w.push (smallSigma1 w[i - 2]! + w[i - 7]! + smallSigma0 w[i - 15]! + w[i - 16]!)
  return w

/-- Applies the compression function to the block at `offset`. -/
def compress (state : Array UInt32) (bytes : ByteArray) (offset : Nat) :
    Array UInt32 := Id.run do
  let w := messageSchedule bytes offset
  let mut a := state[0]!
  let mut b := state[1]!
  let mut c := state[2]!
  let mut d := state[3]!
  let mut e := state[4]!
  let mut f := state[5]!
  let mut g := state[6]!
  let mut h := state[7]!
  for i in [0:roundCount] do
    let t1 := h + bigSigma1 e + ch e f g + roundConstants[i]! + w[i]!
    let t2 := bigSigma0 a + maj a b c
    h := g
    g := f
    f := e
    e := d + t1
    d := c
    c := b
    b := a
    a := t1 + t2
  return #[state[0]! + a, state[1]! + b, state[2]! + c, state[3]! + d,
    state[4]! + e, state[5]! + f, state[6]! + g, state[7]! + h]

/-- Compresses `count` consecutive blocks of `bytes`, starting at byte 0. -/
def compressBlocks (state : Array UInt32) (bytes : ByteArray) (count : Nat) :
    Array UInt32 := Id.run do
  let mut st := state
  for i in [0:count] do
    st := compress st bytes (i * blockSize)
  return st

/-- Big-endian 64-bit encoding of the message length in bits. -/
def encodeBitLength (byteCount : Nat) : ByteArray :=
  let bits : UInt64 := byteCount.toUInt64 * 8
  ByteArray.mk (Array.ofFn (n := lengthFieldSize) fun i =>
    (bits >>> (56 - 8 * i.val.toUInt64)).toUInt8)

/-- Number of zero bytes between the `0x80` marker and the length field. -/
def zeroPadLength (tailLen : Nat) : Nat :=
  (2 * blockSize - tailLen - 1 - lengthFieldSize) % blockSize

/-- The final partial block of `data` followed by the SHA-256 padding. -/
def paddedTail (data : ByteArray) (tailStart : Nat) : ByteArray :=
  let tail := data.extract tailStart data.size
  let zeros := ByteArray.mk (Array.replicate (zeroPadLength tail.size) 0)
  (tail.push paddingMarker) ++ zeros ++ encodeBitLength data.size

/-- Serializes the eight state words as a 32-byte big-endian digest. -/
def serialize (state : Array UInt32) : ByteArray :=
  state.foldl pushWordBE (ByteArray.emptyWithCapacity digestSize)

/-- Computes the 32-byte SHA-256 digest of `data`. -/
def hash (data : ByteArray) : ByteArray :=
  let fullBlocks := data.size / blockSize
  let state := compressBlocks initialState data fullBlocks
  let tail := paddedTail data (fullBlocks * blockSize)
  serialize (compressBlocks state tail (tail.size / blockSize))

end Leanpyter.Crypto.Sha256
