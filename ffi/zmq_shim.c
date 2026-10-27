/*
 * Thin C shim between Lean's FFI and libzmq.
 *
 * Contexts and sockets are passed to Lean as opaque pointers encoded in a
 * USize.  Every IO function returns a Lean IO result; libzmq errors become
 * IO.userError values carrying zmq_strerror() text.  The Lean compiler erases
 * the IO world token, so IO externs take no extra world argument.
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include <lean/lean.h>
#include <zmq.h>

static lean_obj_res io_error(const char *what) {
  char buf[256];
  snprintf(buf, sizeof buf, "%s: %s", what, zmq_strerror(zmq_errno()));
  return lean_io_result_mk_error(lean_mk_io_user_error(lean_mk_string(buf)));
}

static lean_obj_res io_unit(void) {
  return lean_io_result_mk_ok(lean_box(0));
}

static void *as_ptr(size_t handle) { return (void *)handle; }

LEAN_EXPORT lean_obj_res leanpyter_zmq_ctx_new(void) {
  void *ctx = zmq_ctx_new();
  if (ctx == NULL) return io_error("zmq_ctx_new");
  return lean_io_result_mk_ok(lean_box_usize((size_t)ctx));
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_ctx_term(size_t ctx) {
  int rc;
  do {
    rc = zmq_ctx_term(as_ptr(ctx));
  } while (rc != 0 && zmq_errno() == EINTR);
  if (rc != 0) return io_error("zmq_ctx_term");
  return io_unit();
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_socket(size_t ctx, uint32_t type) {
  void *sock = zmq_socket(as_ptr(ctx), (int)type);
  if (sock == NULL) return io_error("zmq_socket");
  return lean_io_result_mk_ok(lean_box_usize((size_t)sock));
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_close(size_t sock) {
  if (zmq_close(as_ptr(sock)) != 0) return io_error("zmq_close");
  return io_unit();
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_setsockopt_int(size_t sock,
                                                      uint32_t option,
                                                      uint32_t value) {
  int v = (int)(int32_t)value;
  if (zmq_setsockopt(as_ptr(sock), (int)option, &v, sizeof v) != 0)
    return io_error("zmq_setsockopt");
  return io_unit();
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_bind(size_t sock, b_lean_obj_arg ep) {
  if (zmq_bind(as_ptr(sock), lean_string_cstr(ep)) != 0)
    return io_error("zmq_bind");
  return io_unit();
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_connect(size_t sock, b_lean_obj_arg ep) {
  if (zmq_connect(as_ptr(sock), lean_string_cstr(ep)) != 0)
    return io_error("zmq_connect");
  return io_unit();
}

/* Returns the endpoint a socket is bound to (useful after binding port 0). */
LEAN_EXPORT lean_obj_res leanpyter_zmq_last_endpoint(size_t sock) {
  char buf[1024];
  size_t len = sizeof buf;
  if (zmq_getsockopt(as_ptr(sock), ZMQ_LAST_ENDPOINT, buf, &len) != 0)
    return io_error("zmq_getsockopt(ZMQ_LAST_ENDPOINT)");
  return lean_io_result_mk_ok(lean_mk_string(buf));
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_send(size_t sock, b_lean_obj_arg data,
                                            uint8_t more) {
  int flags = more ? ZMQ_SNDMORE : 0;
  int rc;
  do {
    rc = zmq_send(as_ptr(sock), lean_sarray_cptr(data), lean_sarray_size(data),
                  flags);
  } while (rc < 0 && zmq_errno() == EINTR);
  if (rc < 0) return io_error("zmq_send");
  return io_unit();
}

/* Blocks until one frame arrives and returns its bytes. */
LEAN_EXPORT lean_obj_res leanpyter_zmq_recv(size_t sock) {
  zmq_msg_t msg;
  zmq_msg_init(&msg);
  int rc;
  do {
    rc = zmq_msg_recv(&msg, as_ptr(sock), 0);
  } while (rc < 0 && zmq_errno() == EINTR);
  if (rc < 0) {
    lean_obj_res err = io_error("zmq_msg_recv");
    zmq_msg_close(&msg);
    return err;
  }
  size_t size = zmq_msg_size(&msg);
  lean_object *arr = lean_alloc_sarray(1, size, size);
  memcpy(lean_sarray_cptr(arr), zmq_msg_data(&msg), size);
  zmq_msg_close(&msg);
  return lean_io_result_mk_ok(arr);
}

/* Whether the last received frame is followed by more frames. */
LEAN_EXPORT lean_obj_res leanpyter_zmq_rcvmore(size_t sock) {
  int more = 0;
  size_t len = sizeof more;
  if (zmq_getsockopt(as_ptr(sock), ZMQ_RCVMORE, &more, &len) != 0)
    return io_error("zmq_getsockopt(ZMQ_RCVMORE)");
  return lean_io_result_mk_ok(lean_box(more ? 1 : 0));
}

/*
 * Waits until the socket is readable.  The timeout is in milliseconds and
 * is encoded as a 32-bit two's complement value; -1 waits forever.
 */
LEAN_EXPORT lean_obj_res leanpyter_zmq_poll_in(size_t sock, uint32_t timeout) {
  zmq_pollitem_t item = {as_ptr(sock), 0, ZMQ_POLLIN, 0};
  int rc = zmq_poll(&item, 1, (long)(int32_t)timeout);
  /* A signal ends the wait early; report "not readable" like a timeout. */
  if (rc < 0 && zmq_errno() == EINTR) return lean_io_result_mk_ok(lean_box(0));
  if (rc < 0) return io_error("zmq_poll");
  return lean_io_result_mk_ok(lean_box((item.revents & ZMQ_POLLIN) ? 1 : 0));
}

LEAN_EXPORT lean_obj_res leanpyter_zmq_version(void) {
  int major, minor, patch;
  zmq_version(&major, &minor, &patch);
  char buf[64];
  snprintf(buf, sizeof buf, "%d.%d.%d", major, minor, patch);
  return lean_io_result_mk_ok(lean_mk_string(buf));
}
