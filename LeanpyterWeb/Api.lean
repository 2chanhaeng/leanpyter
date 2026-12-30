import Lean.Util.Path
import Leanpyter.Engine.ImportCache
import Leanpyter.Service.Editing
import Leanpyter.Service.Execute

/-!
# Browser entry points

The kernel without ZeroMQ, for a WebAssembly build running in a Web Worker.  A
frontend such as JupyterLite builds the wire messages itself, so requests and
replies here are the `content` of Jupyter messages, as JSON.  Nothing here
touches the operating system: what the browser provides comes through `Host`.

Cells run on a thread of the session's own while the calling thread waits and
polls, so that they can be interrupted, and speculation on another, so that
speculation that ignores cancellation does not hold up cells.  Threads started for
each request would each keep their memory, 8 MiB of stack and more, until the
worker returns to its event loop (see `Leanpyter.Service.Spawner`).  The calling
thread is the only one allowed to call `Host.emit`, because it is the worker's
JavaScript thread, so streams are queued and emitted from the polling loop.

Importing costs hundreds of MiB, `import Lean` almost 2 GiB, that are not given
back, and the address space ends at 4 GiB, where the runtime exits and every
environment is lost.  So imports are shared between cells, and a cell whose
import might not fit is refused while its state can still be used.
-/

namespace LeanpyterWeb

open Lean (Json toJson)
open Leanpyter.Engine Leanpyter.Service

/-- What the browser provides. -/
structure Host where
  /-- Sends an output to the frontend.  Only the calling thread may use it. -/
  emit : Json → IO Unit
  /-- Whether the frontend asked to interrupt the running cell. -/
  interrupted : IO Bool
  /-- Clears the interrupt request, before a new request runs. -/
  clearInterrupt : IO Unit
  /-- Bytes allocated on the WebAssembly heap. -/
  heapUsedBytes : IO Nat
  /--
  Resets the current thread's count of the kernel's heartbeats.  Lean's runtime does
  so when a task starts, and the kernel's `maxHeartbeats` limit is on that count; the
  session's threads run each request after this instead.
  -/
  resetKernelHeartbeats : BaseIO Unit

/-- One MiB in bytes. -/
def mib : Nat := 1024 * 1024

/-- When to warn about memory and when to refuse an import. -/
structure MemoryPolicy where
  /-- The size of the address space. -/
  limitBytes : Nat := 4096 * mib
  /--
  Room an import must find.  With the WebAssembly build of Lean 4.36.0, `import Init` took
  370 MiB and `import Lean` 1847 MiB when measured; the JupyterLite kernel sets it from its
  bundle's packs.
  -/
  importReserveBytes : Nat := 2048 * mib
  /-- Allocated bytes above which the frontend is told to expect a restart. -/
  warnBytes : Nat := 3072 * mib
  deriving BEq, Repr

/-- The settings of a session. -/
structure Config where
  /-- Where the `.olean` files are, in the virtual file system. -/
  searchPath : String := "/lib/lean"
  /-- How many stored environments `%env` keeps. -/
  snapshotLimit : Nat := 8
  memory : MemoryPolicy := {}
  deriving BEq, Repr

/-- Reads the settings, each with a default. -/
def Config.ofJson (j : Json) : Config :=
  let d : Config := {}
  { searchPath := fieldD j "searchPath" d.searchPath
    snapshotLimit := fieldD j "snapshotLimit" d.snapshotLimit
    memory := {
      limitBytes := fieldD j "memoryLimitBytes" d.memory.limitBytes
      importReserveBytes := fieldD j "importReserveBytes" d.memory.importReserveBytes
      warnBytes := fieldD j "memoryWarnBytes" d.memory.warnBytes } }

/-- Whether an import might not fit in the address space. -/
def MemoryPolicy.refusesImport (p : MemoryPolicy) (usedBytes : Nat) : Bool :=
  usedBytes + p.importReserveBytes > p.limitBytes

/-- Error name of a refused import. -/
def memoryErrorName : String := "MemoryLimit"

/-- Explains a refused import.  The state is kept, so other cells still run. -/
def memoryRefusal (usedBytes : Nat) : String :=
  s!"leanpyter: not enough memory for this import ({usedBytes / mib} MiB in use). " ++
  "Earlier imports are not freed; a different import list needs new memory. " ++
  "Restart the kernel to import it. Cells without new imports still work."

/-- Warns once memory runs low. -/
def memoryNotice (usedBytes limitBytes : Nat) : String :=
  s!"leanpyter: {usedBytes / mib} MiB of the {limitBytes / mib} MiB address space is in use. " ++
  "If it runs out the kernel stops and the notebook's state is lost.\n"

/--
Explains an error that a browser build reports but a native kernel does not, as
text for `stderr`.
-/
def browserHint? (error : String) : Option String :=
  if (error.splitOn "function not implemented").length > 1 then
    some ("leanpyter: this runs in a browser, which cannot start other processes or " ++
      "use the operating system's services. Tactics such as `bv_decide` need the " ++
      "`cadical` program and do not work here.\n")
  else none

/-- The text between the first `opening` and the `closing` after it. -/
def textBetween? (text opening closing : String) : Option String :=
  match text.splitOn opening with
  | _ :: rest :: _ => (rest.splitOn closing).head?
  | _ => none

/--
The module, or the first component of its name, that an import error says is
missing, so that the frontend can fetch its files and run the cell again.
-/
def missingModule? (error : String) : Option String :=
  if (error.splitOn "does not exist").length > 1 then
    textBetween? error " of module " " does not exist"
  else textBetween? error "unknown module prefix '" "'"

/-- One notebook in a worker. -/
structure Session where
  notebook : Notebook
  host : Host
  config : Config
  cache : IO.Ref ImportCache
  /-- Stream outputs waiting for the calling thread. -/
  streams : IO.Ref (Array (String × String))
  /-- Whether the frontend has been warned about memory. -/
  warned : IO.Ref Bool
  /-- The import made for the cell about to run, and what it added to the messages. -/
  imported : IO.Ref (Option (String × Lean.Environment × Lean.MessageLog))

/-- An importer that first takes the import made for this cell, if there is one. -/
def takeImported (imported : IO.Ref (Option (String × Lean.Environment × Lean.MessageLog)))
    (importer : Importer) : Importer := fun header opts messages ictx => do
  match ← imported.modifyGet (·, none) with
  | some (key, env, added) =>
    if key == importKey header then return (env, messages ++ added)
    importer header opts messages ictx
  | none => importer header opts messages ictx

/--
Starts a session whose cells share imports, with its threads for cells and for
speculation; they end when the session is dropped.
-/
def Session.new (host : Host) (config : Config := {}) : IO Session := do
  let cache ← IO.mkRef {}
  let imported ← IO.mkRef none
  return { notebook := ← Notebook.new { snapshotLimit := config.snapshotLimit }
             (importer := takeImported imported (cachedImport cache))
             (cellThread := ← Spawner.ownThread host.resetKernelHeartbeats)
             (speculationThread := ← Spawner.ownThread host.resetKernelHeartbeats)
           host, config, cache, streams := ← IO.mkRef #[], warned := ← IO.mkRef false, imported }

/-- Sends the queued stream outputs to the frontend. -/
def Session.drain (s : Session) : IO Unit := do
  for (name, text) in ← s.streams.modifyGet (·, #[]) do
    s.host.emit (Json.mkObj [("type", "stream"), ("name", name), ("text", text)])

/-- The frontend of `Service`'s execution: queues streams and watches for interrupts. -/
def Session.frontend (s : Session) : Frontend where
  stream name text := s.streams.modify (·.push (name, text))
  onPoll tk := do
    s.drain
    if ← s.host.interrupted then tk.set

/-- Runs an importer the way `processImports` does, starting from no messages. -/
def importWithInitializers (ictx : Lean.Parser.InputContext)
    (header : Lean.TSyntax ``Lean.Parser.Module.header) (opts : Lean.Options)
    (importer : Importer) : IO (Lean.Environment × Lean.MessageLog) := do
  unsafe Lean.enableInitializersExecution
  importer header opts {} ictx

/-- The code of a request after its magic line, if any. -/
def codeAfterMagic (code : String) : String :=
  match Magic.split code with
  | some (_, rest) => rest
  | none => code

/-- The refusal of a request whose import might not fit, if it is one. -/
def Session.memoryRefusal? (s : Session) (req : ExecuteRequest) : IO (Option String) := do
  let engine ← s.notebook.engine.get
  let imports ← requiresImport (← s.cache.get) engine.current.isSome (codeAfterMagic req.code)
    (baseOptions engine.options)
  unless imports do return none
  let used ← s.host.heapUsedBytes
  return if s.config.memory.refusesImport used then some (memoryRefusal used) else none

/--
Imports a cell's modules on the calling thread and leaves the result for its task.
The file system lives on this thread, and other threads reach it through
Emscripten's proxying.  That was expected to be slow, but with Emscripten 6.0.13 in
Firefox, `Lean.importModules` of `Init` took 0.33 s from a cell's thread too.
-/
def Session.importFirst (s : Session) (req : ExecuteRequest) : IO Unit := do
  let engine ← s.notebook.engine.get
  let opts := baseOptions engine.options
  let code := codeAfterMagic req.code
  if ← requiresImport (← s.cache.get) engine.current.isSome code opts then
    let ictx := Lean.Parser.mkInputContext code "<cell>"
    let (header, _, _) ← Lean.Parser.parseHeader ictx
    let (env, added) ← importWithInitializers ictx header opts s.notebook.importer
    s.imported.set (some (importKey header, env, added))

/-- Warns when memory first runs low, given the bytes in use. -/
def Session.warnAboutMemory (s : Session) (used : Nat) : IO Unit := do
  if used < s.config.memory.warnBytes then
    s.warned.set false
  else unless ← s.warned.get do
    s.warned.set true
    s.frontend.stream "stderr" (memoryNotice used s.config.memory.limitBytes)

/-- Reports an execution's failure as outputs, with hints where the error needs one. -/
def Session.reportFailure (s : Session) (req : ExecuteRequest) (outcome : CodeOutcome) : IO Unit := do
  let some (ename, evalue, traceback) := outcome.failure | return
  unless req.silent do
    let hints := traceback.filterMap browserHint?
    for hint in hints.foldl (fun acc h => if acc.contains h then acc else acc.push h) #[] do
      s.frontend.stream "stderr" hint
    s.drain
    s.host.emit (Json.mkObj (("type", "error") :: errorFields ename evalue traceback))

/-- Adds what the frontend needs to fetch before running the cell again. -/
def withMissingModule (metadata : Json) (outcome : CodeOutcome) : Json :=
  let missing? := outcome.failure.bind fun (_, evalue, _) => missingModule? evalue
  match missing?, metadata.getObjVal? "leanpyter" with
  | some missing, .ok inner =>
    metadata.setObjVal! "leanpyter" (inner.setObjVal! "missingModule" (toJson missing))
  | _, _ => metadata

/-- Adds the bytes in use after the execution, for frontends that show them. -/
def withHeapUsed (metadata : Json) (used : Nat) : Json :=
  match metadata.getObjVal? "leanpyter" with
  | .ok inner => metadata.setObjVal! "leanpyter" (inner.setObjVal! "heapUsedBytes" (toJson used))
  | .error _ => metadata

/-- Runs an execute request: the content of `execute_reply`, and its metadata. -/
def Session.execute (s : Session) (content : Json) : IO Json := do
  let req := ExecuteRequest.ofContent content
  s.host.clearInterrupt
  let count ← s.notebook.nextExecutionCount req.storeHistory req.silent
  let outcome ← match ← s.memoryRefusal? req with
    | some text =>
      pure { failure := some (memoryErrorName, text, #[text]) }
    | none =>
      s.importFirst req
      Leanpyter.Service.execute s.notebook s.frontend req count
  let used ← s.host.heapUsedBytes
  unless req.silent do s.warnAboutMemory used
  s.drain
  s.reportFailure req outcome
  let (reply, metadata) := executeReply count outcome
  let metadata := withHeapUsed (withMissingModule metadata outcome) used
  return Json.mkObj [("content", reply), ("metadata", metadata)]

/-- A reply with status `ok` and these fields. -/
def okContent (fields : List (String × Json)) : Json :=
  Json.mkObj [("content", Json.mkObj (("status", "ok") :: fields))]

/-- Runs one request.  Kinds name Jupyter's requests, without `_request`. -/
def Session.handle (s : Session) (kind : String) (content : Json) : IO Json := do
  let code : String := fieldD content "code" ""
  let cursor : Nat := fieldD content "cursor_pos" code.length
  match kind with
  | "execute" => s.execute content
  | "is_complete" => return Json.mkObj [("content", isCompleteContent code)]
  | "inspect" => okContent <$> inspectFields s.notebook code cursor
  | "complete" => okContent <$> completeFields s.notebook code cursor
  | "memory" =>
    return Json.mkObj [("content", Json.mkObj [("heapUsedBytes", toJson (← s.host.heapUsedBytes)),
      ("cachedImports", toJson (← s.cache.get).entries.size)])]
  | _ => throw <| IO.userError s!"unknown request kind '{kind}'"

/-- Runs one request given as JSON text, answering errors as JSON too. -/
def Session.handleText (s : Session) (kind content : String) : IO String := do
  try
    let content ← IO.ofExcept (Json.parse content)
    return (← s.handle kind content).compress
  catch e =>
    return (Json.mkObj [("kernelError", toString e)]).compress

end LeanpyterWeb
