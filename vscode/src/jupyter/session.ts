/**
 * A running kernel: its process and the client's sockets on its channels.
 * Replies and IOPub messages are matched to requests by the request's
 * `msg_id`.  The connection file is removed once the kernel is ready, as no
 * other client connects to it.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { Dealer, Request as RequestSocket, Subscriber } from "zeromq";
import { deferred, handled, serialized, settlesWithin, withTimeout } from "./async.ts";
import { endpoint, newConnection, writeConnectionFile } from "./connection.ts";
import { kernelArgv, kernelEnv, type Kernelspec } from "./kernelspec.ts";
import {
  decode,
  encode,
  newMessage,
  newSession,
  parentId,
  type JsonObject,
  type Message,
} from "./wire.ts";

/** Channels on which the client sends requests. */
export type RequestChannel = "shell" | "control";

/** A request sent to the kernel. */
export interface Request {
  readonly msgId: string;
  /** The reply on the request's channel. */
  readonly reply: Promise<Message>;
  /** Resolves on the IOPub `idle` status that ends the request's output. */
  readonly idle: Promise<void>;
}

/** How a kernel process ended. */
export interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Options for starting a kernel. */
export interface StartOptions {
  /** Working directory of the kernel process, where it looks for a Lake project. */
  readonly cwd: string;
  /** Receives the kernel's stdout and stderr and the client's notices. */
  readonly log?: (text: string) => void;
  /** Answers `input_request`; without it, input requests get an empty string. */
  readonly input?: (prompt: string, password: boolean) => Promise<string>;
  /** Base environment of the kernel process; defaults to this process's. */
  readonly env?: NodeJS.ProcessEnv;
  /** How long the kernel may take to answer its first `kernel_info_request`. */
  readonly readyTimeoutMs?: number;
}

/** A running kernel. */
export interface Kernel {
  readonly spec: Kernelspec;
  /** The content of the kernel's `kernel_info_reply`. */
  readonly info: JsonObject;
  /** Resolves when the kernel process has ended and the sockets are closed. */
  readonly exited: Promise<Exit>;
  /** Sends a request; `onIopub` receives the IOPub messages it causes. */
  readonly request: (
    channel: RequestChannel,
    msgType: string,
    content?: JsonObject,
    onIopub?: (m: Message) => void,
  ) => Request;
  /** Interrupts the running request, by message or signal as the kernelspec says. */
  readonly interrupt: () => Promise<void>;
  /** Asks the kernel to shut down, killing it if it does not exit in time. */
  readonly shutdown: (restart?: boolean) => Promise<void>;
  /** Whether the kernel answers a heartbeat within `timeoutMs`. */
  readonly heartbeat: (timeoutMs?: number) => Promise<boolean>;
  /** Kills the kernel process without asking it. */
  readonly kill: () => void;
}

/** How long the kernel may take to answer its first `kernel_info_request`. */
export const defaultReadyTimeoutMs = 30_000;

/** How long to wait for the IOPub status of a `kernel_info_request`. */
const iopubWaitMs = 500;

/** How long to wait for replies to `shutdown_request` and `interrupt_request`. */
const controlTimeoutMs = 3_000;

/** How long a kernel that acknowledged a shutdown may take to exit. */
const exitTimeoutMs = 5_000;

/** The callbacks of a request awaiting its reply and `idle` status. */
interface Pending {
  readonly onIopub: (m: Message) => void;
  readonly reply: (m: Message) => void;
  readonly idle: () => void;
  readonly fail: (e: Error) => void;
}

/** Whether a message is the IOPub `idle` status. */
const isIdle = (m: Message): boolean =>
  m.header.msg_type === "status" && m.content["execution_state"] === "idle";

/** Reads frames from a socket until it is closed. */
const pump = async (
  socket: AsyncIterable<Buffer[]>,
  handle: (frames: Buffer[]) => void,
  log: (text: string) => void,
): Promise<void> => {
  try {
    for await (const frames of socket) handle(frames);
  } catch (error) {
    log(`leanpyter: socket failed: ${(error as Error).message}\n`);
  }
};

/** Starts a kernel and waits until it answers on shell and IOPub. */
export const startKernel = async (spec: Kernelspec, options: StartOptions): Promise<Kernel> => {
  const log = options.log ?? (() => undefined);
  const connection = await newConnection(spec.name);
  const connectionFile = await writeConnectionFile(connection);
  const session = newSession(connection.key);
  const [command, ...args] = kernelArgv(spec, connectionFile);
  const child = spawn(command!, args, {
    cwd: options.cwd,
    env: { ...kernelEnv(spec, options.env ?? process.env), JPY_PARENT_PID: String(process.pid) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", log);
  child.stderr.setEncoding("utf8").on("data", log);

  const shell = new Dealer({ routingId: session.id, linger: 0 });
  const stdin = new Dealer({ routingId: session.id, linger: 0 });
  const control = new Dealer({ linger: 0 });
  const iopub = new Subscriber({ linger: 0 });
  const hb = new RequestSocket({ linger: 0, relaxed: true, correlate: true });
  const sockets = [shell, stdin, control, iopub, hb] as const;
  iopub.subscribe();
  shell.connect(endpoint(connection, "shell"));
  stdin.connect(endpoint(connection, "stdin"));
  control.connect(endpoint(connection, "control"));
  iopub.connect(endpoint(connection, "iopub"));
  hb.connect(endpoint(connection, "hb"));
  const send = {
    shell: serialized((frames: Buffer[]) => shell.send(frames)),
    control: serialized((frames: Buffer[]) => control.send(frames)),
    stdin: serialized((frames: Buffer[]) => stdin.send(frames)),
  };

  const pending = new Map<string, Pending>();
  const exit = deferred<Exit>();
  const close = (): void => {
    sockets.forEach((socket) => socket.close());
    pending.forEach((p) => p.fail(new Error("the kernel exited")));
    pending.clear();
    void fs.rm(connectionFile, { force: true });
  };
  child.once("exit", (code, signal) => {
    close();
    exit.resolve({ code, signal });
  });
  child.once("error", (error) => {
    log(`leanpyter: cannot start ${command}: ${error.message}\n`);
    if (child.pid === undefined) {
      close();
      exit.resolve({ code: null, signal: null });
    }
  });

  /** Decodes frames, logging and dropping invalid messages. */
  const receive = (channel: string, frames: Buffer[]): Message | undefined => {
    try {
      return decode(session.key, frames);
    } catch (error) {
      log(`leanpyter: ${channel}: dropped message: ${(error as Error).message}\n`);
      return undefined;
    }
  };
  const onReply = (channel: string) => (frames: Buffer[]) => {
    const m = receive(channel, frames);
    const id = m && parentId(m);
    if (m && id !== undefined) pending.get(id)?.reply(m);
  };
  const onIopub = (frames: Buffer[]) => {
    const m = receive("iopub", frames);
    const id = m && parentId(m);
    const p = id === undefined ? undefined : pending.get(id);
    if (m && p) {
      p.onIopub(m);
      if (isIdle(m)) p.idle();
    }
  };
  const onInput = (frames: Buffer[]) => {
    const m = receive("stdin", frames);
    if (m?.header.msg_type !== "input_request") return;
    const prompt = typeof m.content["prompt"] === "string" ? m.content["prompt"] : "";
    const answer = options.input?.(prompt, m.content["password"] === true) ?? Promise.resolve("");
    void answer.then((value) => {
      const reply = { ...newMessage(session, "input_reply", { value }), parentHeader: m.header };
      return send.stdin(encode(session.key, reply));
    });
  };
  void pump(shell, onReply("shell"), log);
  void pump(control, onReply("control"), log);
  void pump(iopub, onIopub, log);
  void pump(stdin, onInput, log);

  const request: Kernel["request"] = (channel, msgType, content = {}, onIopubMessage) => {
    const m = newMessage(session, msgType, content);
    const msgId = m.header.msg_id;
    const reply = deferred<Message>();
    const idle = deferred<void>();
    const progress = { replied: false, idled: false };
    const settle = (key: keyof typeof progress) => {
      progress[key] = true;
      if (progress.replied && progress.idled) pending.delete(msgId);
    };
    pending.set(msgId, {
      onIopub: onIopubMessage ?? (() => undefined),
      reply: (r) => {
        reply.resolve(r);
        settle("replied");
      },
      idle: () => {
        idle.resolve();
        settle("idled");
      },
      fail: (e) => {
        reply.reject(e);
        idle.reject(e);
      },
    });
    send[channel](encode(session.key, m)).catch((e: unknown) =>
      pending.get(msgId)?.fail(e as Error),
    );
    return { msgId, reply: reply.promise, idle: idle.promise };
  };

  /** Sends `kernel_info_request` until both its reply and IOPub status arrive. */
  const waitForReady = async (deadline: number): Promise<Message> => {
    const r = request("shell", "kernel_info_request");
    try {
      const reply = await withTimeout(r.reply, deadline - Date.now());
      if (await settlesWithin(r.idle, iopubWaitMs)) return reply;
    } finally {
      pending.delete(r.msgId);
    }
    if (Date.now() > deadline) throw new Error("the kernel did not connect to IOPub");
    return waitForReady(deadline);
  };

  const hbPing = serialized(async (timeoutMs: number): Promise<boolean> => {
    hb.receiveTimeout = timeoutMs;
    try {
      await hb.send("ping");
      await hb.receive();
      return true;
    } catch {
      return false;
    }
  });

  const kill = (): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };

  const kernel = (info: JsonObject): Kernel => ({
    spec,
    info,
    exited: exit.promise,
    request,
    interrupt: async () => {
      if (spec.interruptMode === "signal") {
        child.kill("SIGINT");
        return;
      }
      await withTimeout(request("control", "interrupt_request").reply, controlTimeoutMs);
    },
    shutdown: async (restart = false) => {
      await settlesWithin(
        request("control", "shutdown_request", { restart }).reply,
        controlTimeoutMs,
      );
      if (!(await settlesWithin(exit.promise, exitTimeoutMs))) kill();
      await exit.promise;
    },
    heartbeat: (timeoutMs = 1_000) => hbPing(timeoutMs),
    kill,
  });

  const timeoutMs = options.readyTimeoutMs ?? defaultReadyTimeoutMs;
  const exitedEarly = handled(
    exit.promise.then((e): never => {
      throw new Error(`the kernel exited during startup (code ${e.code}, signal ${e.signal})`);
    }),
  );
  try {
    const reply = await Promise.race([waitForReady(Date.now() + timeoutMs), exitedEarly]);
    await fs.rm(connectionFile, { force: true });
    return kernel(reply.content);
  } catch (error) {
    kill();
    await exit.promise;
    throw error;
  }
};
