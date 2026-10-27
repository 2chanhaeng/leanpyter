import Std.Data.HashSet

/-!
# Replay protection

Like `jupyter_client.session.Session`, the kernel remembers the signatures
of recent messages and drops a message whose signature it has already seen,
so a captured request cannot be executed twice.
-/

namespace Leanpyter.Kernel

/-- How many recent signatures are remembered. -/
def digestHistorySize : Nat := 65536

/-- Recently seen signatures, oldest first in `order`. -/
structure DigestHistory where
  seen : Std.HashSet String := {}
  order : Array String := #[]
  limit : Nat := digestHistorySize

/--
Records a signature.  Returns `false` if it was already present, i.e. the
message is a replay.  Empty signatures (signing disabled) are never
recorded.
-/
def DigestHistory.record (h : DigestHistory) (signature : String) : Bool × DigestHistory :=
  if signature.isEmpty then (true, h)
  else if h.seen.contains signature then (false, h)
  else
    let (seen, order) :=
      if h.order.size < h.limit then (h.seen, h.order)
      else (h.seen.erase h.order[0]!, h.order.extract 1 h.order.size)
    (true, { h with seen := seen.insert signature, order := order.push signature })

end Leanpyter.Kernel
