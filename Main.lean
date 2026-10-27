import Leanpyter

def usage : String :=
  s!"leanpyter {Leanpyter.version}\nusage: leanpyter -f <connection_file>"

def main (args : List String) : IO UInt32 := do
  match args with
  | ["--version"] => IO.println Leanpyter.version; pure 0
  | _ => IO.eprintln usage; pure 1
