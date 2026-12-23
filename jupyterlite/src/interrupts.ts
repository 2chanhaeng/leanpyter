/**
 * Getting JupyterLite's interrupt to the running cell.
 *
 * JupyterLite 0.9's kernel client answers an interrupt by cancelling the
 * requests queued behind the running one; it never tells the kernel.  So the
 * plugin wraps the `interrupt` method of the `IKernelClient` instance: for a
 * Lean kernel it first sets the shared interrupt flag, then lets the original
 * method cancel the queue as before.  Other kernels are left alone.
 */

/** The method of JupyterLite's kernel client that this wraps. */
export interface InterruptibleClient {
  interrupt(kernelId: string): Promise<void>;
}

/**
 * Makes `client.interrupt` call `interruptKernel` before its own behavior.
 * `interruptKernel` does nothing for ids of other kernels.
 */
export const routeInterrupts = (
  client: InterruptibleClient,
  interruptKernel: (kernelId: string) => void,
): void => {
  const original = client.interrupt.bind(client);
  client.interrupt = async (kernelId: string): Promise<void> => {
    interruptKernel(kernelId);
    await original(kernelId);
  };
};
