/*
 * What the browser build needs besides Lean: booting the runtime, the functions
 * that `LeanpyterWeb.Exports` declares, and the calls JavaScript makes.
 *
 * JavaScript sets the frontend's callback as `Module.leanpyterEmit`, and sets
 * the interrupt flag with `Atomics.store` on the shared memory at the address
 * `leanpyter_web_interrupt_flag` returns, since the worker's thread is busy
 * running the request.
 */
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <emscripten.h>
#include <lean/lean.h>

extern void lean_initialize(void);
extern void lean_init_task_manager_using(unsigned num_workers);
extern lean_object *initialize_leanpyter_LeanpyterWeb(uint8_t builtin);
extern lean_object *leanpyter_web_init(lean_object *config);
extern lean_object *leanpyter_web_request(lean_object *kind, lean_object *content);

/* Task manager workers.  Keep below PTHREAD_POOL_SIZE: cells need threads too. */
#define WORKERS 4

static atomic_int interrupt_flag;

LEAN_EXPORT lean_obj_res leanpyter_web_emit(b_lean_obj_arg text) {
  const char *chars = lean_string_cstr(text);
  EM_ASM({ Module.leanpyterEmit(UTF8ToString($0)); }, chars);
  return lean_io_result_mk_ok(lean_box(0));
}

LEAN_EXPORT lean_obj_res leanpyter_web_interrupted(void) {
  return lean_io_result_mk_ok(lean_box(atomic_load(&interrupt_flag) != 0));
}

LEAN_EXPORT lean_obj_res leanpyter_web_clear_interrupt(void) {
  atomic_store(&interrupt_flag, 0);
  return lean_io_result_mk_ok(lean_box(0));
}

/*
 * `lean::reset_heartbeat` of Lean's src/runtime/interrupt.cpp, which has C++ linkage only: resets
 * the calling thread's count of the kernel's heartbeats, as the task manager does when a task
 * starts.
 */
extern void lean_reset_kernel_heartbeats(void) __asm__("_ZN4lean15reset_heartbeatEv");

LEAN_EXPORT lean_obj_res leanpyter_web_reset_kernel_heartbeats(void) {
  lean_reset_kernel_heartbeats();
  return lean_io_result_mk_ok(lean_box(0));
}

/* The allocator below mimalloc (`-sMALLOC=mimalloc`), which takes memory with `sbrk`. */
extern size_t emmalloc_free_dynamic_memory(void);

/*
 * Bytes of the address space in use: everything below the end of the heap (static data, the main
 * thread's stack, and the heap), less the free memory of emmalloc.  The pages that mimalloc holds
 * count as used even when Lean freed them, so this is an upper bound of what is allocated.  mimalloc
 * has no `mallinfo`.
 */
LEAN_EXPORT lean_obj_res leanpyter_web_heap_used(void) {
  size_t used = (size_t)sbrk(0) - emmalloc_free_dynamic_memory();
  return lean_io_result_mk_ok(lean_box_uint32((uint32_t)used));
}

/* A `malloc`ed copy of an IO result's string, for JavaScript to free. */
static char *take_string(lean_object *result) {
  if (!lean_io_result_is_ok(result)) {
    lean_io_result_show_error(result);
    lean_dec_ref(result);
    return strdup("{\"kernelError\":\"see the console\"}");
  }
  char *copy = strdup(lean_string_cstr(lean_io_result_get_value(result)));
  lean_dec_ref(result);
  return copy;
}

EMSCRIPTEN_KEEPALIVE atomic_int *leanpyter_web_interrupt_flag(void) {
  return &interrupt_flag;
}

/* Initializes Lean once.  Returns 0 on success. */
EMSCRIPTEN_KEEPALIVE int leanpyter_web_boot(void) {
  lean_initialize();
  lean_object *result = initialize_leanpyter_LeanpyterWeb(1);
  if (!lean_io_result_is_ok(result)) {
    lean_io_result_show_error(result);
    lean_dec_ref(result);
    return 1;
  }
  lean_dec_ref(result);
  lean_io_mark_end_initialization();
  lean_init_task_manager_using(WORKERS);
  return 0;
}

EMSCRIPTEN_KEEPALIVE char *leanpyter_web_call_init(const char *config) {
  return take_string(leanpyter_web_init(lean_mk_string(config)));
}

EMSCRIPTEN_KEEPALIVE char *leanpyter_web_call(const char *kind, const char *content) {
  return take_string(leanpyter_web_request(lean_mk_string(kind), lean_mk_string(content)));
}
