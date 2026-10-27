/*
 * Process helpers missing from Lean's standard library.
 */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <unistd.h>

#include <lean/lean.h>

static uint32_t startup_ppid;

/*
 * Runs when the executable is loaded, before Lean's module initializers, so
 * a parent that dies while the kernel starts is still the one recorded.
 */
__attribute__((constructor)) static void record_startup_ppid(void) {
  startup_ppid = (uint32_t)getppid();
}

/* The parent process id when the executable was loaded. */
LEAN_EXPORT lean_obj_res leanpyter_startup_ppid(void) {
  return lean_io_result_mk_ok(lean_box_uint32(startup_ppid));
}

/* The parent process id, used to exit when the Jupyter server dies. */
LEAN_EXPORT lean_obj_res leanpyter_getppid(void) {
  return lean_io_result_mk_ok(lean_box_uint32((uint32_t)getppid()));
}

/* Whether a process with this id exists (possibly owned by another user). */
LEAN_EXPORT lean_obj_res leanpyter_process_exists(uint32_t pid) {
  /* Ids that do not fit pid_t would name process groups when negative. */
  int exists = pid > 0 && pid <= INT32_MAX &&
               (kill((pid_t)pid, 0) == 0 || errno == EPERM);
  return lean_io_result_mk_ok(lean_box(exists));
}
