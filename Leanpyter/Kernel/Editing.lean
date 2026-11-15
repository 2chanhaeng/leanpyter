import Leanpyter.Kernel.Handlers
import Leanpyter.Service.Editing

/-!
# Editing support

Handlers for `is_complete_request`, `inspect_request`, and `complete_request`
on `Service`'s answers.
-/

namespace Leanpyter.Kernel

/-- Answers `is_complete_request`. -/
def isComplete : Handler := fun _ msg =>
  return some { msgType := "is_complete_reply"
                content := Service.isCompleteContent (contentD msg "code" "") }

/-- Answers `inspect_request`. -/
def inspect : Handler := fun k msg => do
  let code := contentD msg "code" ""
  let cursor := contentD msg "cursor_pos" code.length
  return okReply "inspect_reply" (← Service.inspectFields k.notebook code cursor)

/-- Answers `complete_request`. -/
def complete : Handler := fun k msg => do
  let code := contentD msg "code" ""
  let cursor := contentD msg "cursor_pos" code.length
  return okReply "complete_reply" (← Service.completeFields k.notebook code cursor)

end Leanpyter.Kernel
