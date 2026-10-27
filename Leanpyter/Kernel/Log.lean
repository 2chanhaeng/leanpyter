/-!
# Kernel logging

Diagnostics go to stderr, which Jupyter forwards to the server log.
-/

namespace Leanpyter.Kernel

/-- Writes a diagnostic line to stderr. -/
def log (message : String) : IO Unit := do
  let stderr ← IO.getStderr
  stderr.putStrLn s!"[leanpyter] {message}"
  stderr.flush

end Leanpyter.Kernel
