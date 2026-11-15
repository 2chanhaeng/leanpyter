import Leanpyter.Engine.Runner

/-!
# Reusing imported environments

Importing reads every module of the closure into memory.  Without `mmap`, as
in WebAssembly, each import costs the size of those files again and its memory
stays allocated, so re-running a cell that starts with `import` eventually
exhausts the 4 GiB address space.

An `Environment` is an immutable value, so a cell that imports the same modules
with the same options can share it: each cell still gets a fresh command state.

This is not the default.  Natively, a Lake project's modules may be rebuilt
while the kernel runs, and importing them again must see the new files.  Only
imports that succeeded without any message are remembered, since the messages
of an import hold positions in the cell that requested it.
-/

namespace Leanpyter.Engine

open Lean Elab

/-- One imported environment and what it was imported with. -/
structure ImportCache.Entry where
  imports : String
  opts : Options
  env : Environment

/-- The environments imported so far. -/
structure ImportCache where
  entries : Array ImportCache.Entry := #[]

/--
Identifies the modules a header imports, in order.  `Init` is imported implicitly,
so an empty header and `import Init` list it once and twice but mean the same.
-/
def importKey (header : TSyntax ``Parser.Module.header) : String :=
  let imports := (Elab.headerToImports header).foldl (init := #[]) fun acc i =>
    if acc.any (·.module == i.module) then acc else acc.push i
  toString (repr imports)

/-- The environment remembered for an import, if any. -/
def ImportCache.find? (cache : ImportCache) (key : String) (opts : Options) :
    Option Environment :=
  (cache.entries.find? fun e => e.imports == key && e.opts == opts).map (·.env)

/-- An importer that reuses the environments remembered in `cache`. -/
def cachedImport (cache : IO.Ref ImportCache) (importer : Importer := freshImport) : Importer :=
  fun header opts messages ictx => do
    let key := importKey header
    if let some env := (← cache.get).find? key opts then return (env, messages)
    let (env, added) ← importer header opts {} ictx
    if added.toList.isEmpty then
      cache.modify fun c => { c with entries := c.entries.push { imports := key, opts, env } }
    return (env, messages ++ added)

/--
Whether running `code` would read modules into memory: its header is not empty,
or nothing has run yet, and the import is not remembered.
-/
def requiresImport (cache : ImportCache) (hasState : Bool) (code : String) (opts : Options) :
    IO Bool := do
  let (header, _, _) ← Parser.parseHeader (Parser.mkInputContext code "<cell>")
  if hasState && headerIsEmpty header then return false
  return (cache.find? (importKey header) opts).isNone

end Leanpyter.Engine
