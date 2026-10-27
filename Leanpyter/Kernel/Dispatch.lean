import Leanpyter.Kernel.Editing
import Leanpyter.Kernel.Execute

/-!
# Handler tables

Which handler answers each message type on the shell and control channels.
-/

namespace Leanpyter.Kernel

/-- Handlers for the shell channel. -/
def shellHandlers : List (String × Handler) := [
  ("kernel_info_request", kernelInfo),
  ("execute_request", execute),
  ("is_complete_request", isComplete),
  ("complete_request", complete),
  ("inspect_request", inspect),
  ("history_request", history),
  ("comm_info_request", commInfo),
  ("shutdown_request", shutdown)]

/-- Handlers for the control channel. -/
def controlHandlers : List (String × Handler) := [
  ("kernel_info_request", kernelInfo),
  ("shutdown_request", shutdown),
  ("interrupt_request", interrupt)]

end Leanpyter.Kernel
