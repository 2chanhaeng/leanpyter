import Lean.Data.Json

/-!
# Connection files

Jupyter starts a kernel with the path of a JSON connection file that names
the transport, address, ports, and signing key.
-/

namespace Leanpyter.Protocol

open Lean (Json FromJson fromJson?)

/-- The contents of a Jupyter connection file. -/
structure ConnectionInfo where
  transport : String
  ip : String
  shellPort : Nat
  iopubPort : Nat
  stdinPort : Nat
  controlPort : Nat
  hbPort : Nat
  key : String
  signatureScheme : String
  deriving Repr, BEq

/-- Reads a field, naming it in the error message. -/
private def field [FromJson α] (j : Json) (name : String) : Except String α :=
  match j.getObjValAs? α name with
  | .ok v => .ok v
  | .error e => .error s!"connection file: field '{name}': {e}"

/-- Reads an optional field, falling back to a default when absent. -/
private def fieldD [FromJson α] (j : Json) (name : String) (dflt : α) : Except String α :=
  match j.getObjVal? name with
  | .ok v => fromJson? v
  | .error _ => .ok dflt

instance : FromJson ConnectionInfo where
  fromJson? j := do
    return {
      transport := ← fieldD j "transport" "tcp"
      ip := ← fieldD j "ip" "127.0.0.1"
      shellPort := ← field j "shell_port"
      iopubPort := ← field j "iopub_port"
      stdinPort := ← field j "stdin_port"
      controlPort := ← field j "control_port"
      hbPort := ← field j "hb_port"
      key := ← fieldD j "key" ""
      signatureScheme := ← fieldD j "signature_scheme" "hmac-sha256"
    }

/-- The only signature scheme the kernel implements. -/
def supportedScheme : String := "hmac-sha256"

/-- Parses connection file contents and checks the signature scheme. -/
def ConnectionInfo.parse (text : String) : Except String ConnectionInfo := do
  let info : ConnectionInfo ← Json.parse text >>= fromJson?
  unless info.key.isEmpty || info.signatureScheme == supportedScheme do
    throw s!"unsupported signature scheme '{info.signatureScheme}'"
  return info

/-- Loads and parses a connection file. -/
def ConnectionInfo.load (path : System.FilePath) : IO ConnectionInfo := do
  match ConnectionInfo.parse (← IO.FS.readFile path) with
  | .ok info => return info
  | .error e => throw <| IO.userError s!"{path}: {e}"

/-- The ZeroMQ endpoint for a port, e.g. `tcp://127.0.0.1:5555`. -/
def ConnectionInfo.endpoint (info : ConnectionInfo) (port : Nat) : String :=
  match info.transport with
  | "ipc" => s!"ipc://{info.ip}-{port}"
  | t => s!"{t}://{info.ip}:{port}"

end Leanpyter.Protocol
