/-!
# Strings from characters

`String.ofList` must not be used on a list that may end in the tail of a
`String.toList` result, such as `s.toList` itself or `s.toList.take n`.  On 32-bit
platforms, which include WebAssembly, the runtime up to Lean v4.35.0 builds that tail
as a heap object instead of the scalar `[]`, and `String.ofList` then reads past the
end of the list and crashes the process (leanprover/lean4#15530).
-/

namespace Leanpyter.Engine

/-- The string of these characters, in order. -/
def stringOfChars (chars : List Char) : String :=
  chars.foldl String.push ""

end Leanpyter.Engine
