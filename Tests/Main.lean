import Leanpyter

def main : IO UInt32 := do
  if Leanpyter.version.isEmpty then
    IO.eprintln "version must not be empty"
    return 1
  IO.println "all tests passed"
  return 0
