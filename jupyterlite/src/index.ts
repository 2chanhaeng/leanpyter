/**
 * The JupyterLite plugin: registers the `leanpyter` kernelspec, whose kernels
 * run Lean in a worker, and routes interrupts to them.
 */
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { PageConfig } from "@jupyterlab/coreutils";
import type { KernelSpec } from "@jupyterlab/services";
import { IKernelClient, IKernelSpecs, type IKernel } from "@jupyterlite/services";
import { isolationProblem } from "./isolation.ts";
import { messageOf } from "./json.ts";
import { LeanKernel } from "./kernel.ts";
import { routeInterrupts } from "./interrupts.ts";
import type { FromWorker } from "./protocol.ts";
import { failedSession, startSession, type PortFactory, type Session } from "./session.ts";
import {
  bundleUrlProblem,
  PLUGIN_ID,
  pluginSettings,
  readSettings,
  type Settings,
} from "./settings.ts";

/** The kernelspec, named and described as the native kernel's (`Leanpyter/Kernel/Spec.lean`). */
const KERNELSPEC: KernelSpec.ISpecModel = Object.freeze({
  name: "leanpyter",
  display_name: "Lean 4",
  language: "lean4",
  argv: [],
  interrupt_mode: "message",
  metadata: { debugger: false },
  resources: {},
});

/** The worker script, which the build emits next to this module. */
const workerUrl = (): URL => new URL("./leanpyter.worker.js", import.meta.url);

/** Starts the kernel's module worker. */
const webWorkerPort =
  (url: URL): PortFactory =>
  (onMessage, onError) => {
    const worker = new Worker(url, { type: "module", name: "leanpyter" });
    worker.onmessage = (event: MessageEvent<FromWorker>) => onMessage(event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      onError(event.message || `the worker script ${url.href} did not load`);
    };
    worker.onmessageerror = () => onError("a message from the worker could not be read");
    return { post: (message) => worker.postMessage(message), terminate: () => worker.terminate() };
  };

/** A session for a new kernel, or one that explains why the kernel cannot run here. */
const newSession = (settings: Settings | Error): Session => {
  if (settings instanceof Error)
    return failedSession(`leanpyter cannot start: ${settings.message}`);
  const problem =
    isolationProblem(globalThis) ?? bundleUrlProblem(settings.bundleUrl, location.origin);
  return problem !== undefined
    ? failedSession(problem)
    : startSession(
        {
          bundleUrl: settings.bundleUrl,
          init: settings.init,
          useCache: settings.useCache,
          preload: settings.preload,
        },
        webWorkerPort(workerUrl()),
      );
};

/** Reads the settings, or the error that makes them unusable. */
const loadSettings = (): Settings | Error => {
  try {
    const siteUrl = new URL(PageConfig.getBaseUrl(), location.href).href;
    return readSettings(pluginSettings(PageConfig.getOption("litePluginSettings")), siteUrl);
  } catch (error) {
    return new Error(messageOf(error));
  }
};

const plugin: JupyterFrontEndPlugin<void> = {
  id: PLUGIN_ID,
  description: "A Lean 4 kernel running leanpyter's WebAssembly build in a worker.",
  autoStart: true,
  requires: [IKernelSpecs],
  optional: [IKernelClient],
  activate: (
    _app: JupyterFrontEnd,
    kernelspecs: IKernelSpecs,
    kernelClient: IKernelClient | null,
  ) => {
    const settings = loadSettings();
    const kernels = new Map<string, LeanKernel>();
    kernelspecs.register({
      spec: KERNELSPEC,
      create: async (options: IKernel.IOptions): Promise<IKernel> => {
        const kernel = new LeanKernel({
          ...options,
          session: newSession(settings),
          preload: settings instanceof Error ? [] : settings.preload,
        });
        kernels.set(options.id, kernel);
        kernel.disposed.connect(() => {
          if (kernels.get(options.id) === kernel) kernels.delete(options.id);
        });
        return kernel;
      },
    });
    if (kernelClient !== null) routeInterrupts(kernelClient, (id) => kernels.get(id)?.interrupt());
  },
};

export default [plugin];
