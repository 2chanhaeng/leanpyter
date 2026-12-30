/-!
# Where requests run their code

A request runs its code on a thread other than the caller's, so that the caller
can poll for interrupts and give up on speculation that takes too long.  The
native kernel starts a dedicated thread for each request.  The browser build
runs them on threads of the session's own instead: Emscripten frees the memory
of a thread that ended, its 8 MiB stack and its allocator's pages, and gives its
Web Worker back to the pool only when the runtime's main thread returns to the
event loop, which it does not while it waits for a request.
-/

namespace Leanpyter.Service

/-- Starts jobs on a thread other than the caller's. -/
structure Spawner where
  /-- Starts a job; it must not block the caller. -/
  start : BaseIO Unit → BaseIO Unit

/-- A new dedicated thread for each job. -/
def Spawner.dedicated : Spawner where
  start job := discard <| BaseIO.asTask job (prio := .dedicated)

/-- Error of a job that never ran because its thread stopped. -/
def spawnerStopped : IO.Error := .userError "the thread that was to run the code stopped"

/-- Runs `act` as a job of the spawner; the task ends with its result. -/
def Spawner.run (s : Spawner) (act : IO α) : BaseIO (Task (Except IO.Error α)) := do
  let result ← IO.Promise.new
  s.start do result.resolve (← act.toBaseIO)
  return result.resultD (.error spawnerStopped)

/-- A job of a thread of its own, and the task that brings the next one. -/
structure QueuedJob where
  job : BaseIO Unit
  /-- `none` once the spawner is dropped. -/
  next : Task (Option QueuedJob)
  deriving Nonempty

/-- Runs the jobs that `next` brings, each after `beforeJob`, until there are no more. -/
partial def serveJobs (beforeJob : BaseIO Unit) (next : Task (Option QueuedJob)) : BaseIO Unit := do
  let some queued ← IO.wait next | return
  beforeJob
  queued.job
  serveJobs beforeJob queued.next

/--
A dedicated thread, started now, that runs the jobs one after another in the
order they were started, each after `beforeJob`.  The thread ends when the
spawner is dropped and its last job has finished.
-/
def Spawner.ownThread (beforeJob : BaseIO Unit := pure ()) : BaseIO Spawner := do
  let first ← IO.Promise.new
  let last ← IO.mkRef first
  discard <| BaseIO.asTask (serveJobs beforeJob first.result?) (prio := .dedicated)
  return { start := fun job => do
    let next ← IO.Promise.new
    (← last.swap next).resolve { job, next := next.result? } }

end Leanpyter.Service
