/**
 * The JupyterLite kernel: a `BaseKernel` whose requests go to the core, which
 * runs them in a worker.  The core sends its own messages, because the base
 * class sends `execute_reply` without metadata, counts executions itself, and
 * does not answer `comm_info_request`.
 */
import type { KernelMessage } from "@jupyterlab/services";
import { BaseKernel, type IKernel } from "@jupyterlite/services";
import { createCore, type Core } from "./core.ts";
import type { Request } from "./messages.ts";
import type { Session } from "./session.ts";

/** Used by the abstract methods that `handleMessage` makes unnecessary. */
const HANDLED_BY_MESSAGES = "LeanKernel answers this request in handleMessage";

/** A Lean kernel running in a worker. */
export class LeanKernel extends BaseKernel {
  readonly #core: Core;

  constructor(
    options: IKernel.IOptions & { readonly session: Session; readonly preload: readonly string[] },
  ) {
    super(options);
    this.#core = createCore({
      send: (message) => options.sendMessage(message as unknown as KernelMessage.IMessage),
      session: options.session,
      preload: options.preload,
      now: () => performance.now(),
    });
  }

  /** Handles every message itself, sending status, outputs, and replies. */
  override async handleMessage(msg: KernelMessage.IMessage): Promise<void> {
    await this.#core.handle(msg as unknown as Request);
  }

  /** Interrupts the running cell through the shared interrupt flag. */
  interrupt(): void {
    this.#core.interrupt();
  }

  /** Terminates the worker; a restart creates a new kernel with a new worker. */
  override dispose(): void {
    if (this.isDisposed) return;
    this.#core.dispose();
    super.dispose();
  }

  async kernelInfoRequest(): Promise<KernelMessage.IInfoReplyMsg["content"]> {
    return (await this.#core.kernelInfo()) as unknown as KernelMessage.IInfoReplyMsg["content"];
  }

  async executeRequest(): Promise<KernelMessage.IExecuteReplyMsg["content"]> {
    throw new Error(HANDLED_BY_MESSAGES);
  }

  async completeRequest(): Promise<KernelMessage.ICompleteReplyMsg["content"]> {
    throw new Error(HANDLED_BY_MESSAGES);
  }

  async inspectRequest(): Promise<KernelMessage.IInspectReplyMsg["content"]> {
    throw new Error(HANDLED_BY_MESSAGES);
  }

  async isCompleteRequest(): Promise<KernelMessage.IIsCompleteReplyMsg["content"]> {
    throw new Error(HANDLED_BY_MESSAGES);
  }

  async commInfoRequest(): Promise<KernelMessage.ICommInfoReplyMsg["content"]> {
    return { status: "ok", comms: {} };
  }

  inputReply(): void {}

  async commOpen(): Promise<void> {}

  async commMsg(): Promise<void> {}

  async commClose(): Promise<void> {}
}
