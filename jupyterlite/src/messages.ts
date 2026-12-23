/**
 * Jupyter messages the kernel sends, built from the request they answer, and
 * the outputs and replies of the WebAssembly kernel read from JSON text.
 * Shapes follow the messaging protocol 5.3, as the native kernel's
 * `Leanpyter/Kernel/` sends them.
 */
import { isObject, parseObject, type JsonObject } from "./json.ts";

/** Protocol version in headers, as the native kernel announces. */
export const PROTOCOL_VERSION = "5.3";

/** A message header. */
export interface Header {
  readonly msg_id: string;
  readonly msg_type: string;
  readonly session: string;
  readonly username: string;
  readonly date: string;
  readonly version: string;
}

/** Channels that kernel messages travel on. */
export type Channel = "shell" | "iopub" | "stdin" | "control";

/** A Jupyter message as JupyterLite passes it around. */
export interface Message {
  readonly header: Header;
  readonly parent_header: Header | Readonly<Record<string, never>>;
  readonly channel: Channel;
  readonly content: JsonObject;
  readonly metadata: JsonObject;
  readonly buffers: readonly ArrayBuffer[];
}

/** A request as the kernel receives it. */
export interface Request {
  readonly header: Header;
  readonly channel?: string;
  readonly content: JsonObject;
}

/** A new message answering `parent`, in its session. */
export const reply = (
  parent: Request,
  channel: Channel,
  msgType: string,
  content: JsonObject,
  metadata: JsonObject = {},
): Message => ({
  header: {
    msg_id: crypto.randomUUID(),
    msg_type: msgType,
    session: parent.header.session,
    username: parent.header.username,
    date: new Date().toISOString(),
    version: PROTOCOL_VERSION,
  },
  parent_header: parent.header,
  channel,
  content,
  metadata,
  buffers: [],
});

/** The reply type of a request type, e.g. `execute_reply`. */
export const replyType = (requestType: string): string =>
  `${requestType.replace(/_request$/, "")}_reply`;

/** An IOPub `status` message. */
export const status = (parent: Request, state: "busy" | "idle"): Message =>
  reply(parent, "iopub", "status", { execution_state: state });

/** The `execute_input` message announcing a cell's code and count. */
export const executeInput = (parent: Request, code: string, count: number): Message =>
  reply(parent, "iopub", "execute_input", { code, execution_count: count });

/** A `stream` output. */
export const stream = (parent: Request, name: "stdout" | "stderr", text: string): Message =>
  reply(parent, "iopub", "stream", { name, text });

/** Content fields of an error, shared by the `error` output and the reply. */
export interface ErrorFields {
  readonly ename: string;
  readonly evalue: string;
  readonly traceback: readonly string[];
}

/** An `error` output. */
export const errorOutput = (parent: Request, error: ErrorFields): Message =>
  reply(parent, "iopub", "error", { ...error });

/** A plain text `display_data`, or an update of it through its display id. */
export const display = (
  parent: Request,
  update: boolean,
  displayId: string,
  text: string,
): Message =>
  reply(parent, "iopub", update ? "update_display_data" : "display_data", {
    data: { "text/plain": text },
    metadata: {},
    transient: { display_id: displayId },
  });

/** An `execute_reply` with its metadata. */
export const executeReply = (
  parent: Request,
  content: JsonObject,
  metadata: JsonObject = {},
): Message => reply(parent, "shell", "execute_reply", content, metadata);

/** The content of an execute reply for an error found on the page, not by Lean. */
export const errorReplyContent = (count: number, error: ErrorFields): JsonObject => ({
  status: "error",
  execution_count: count,
  ...error,
});

/** The content of an execution aborted after an earlier failure. */
export const ABORTED_CONTENT: JsonObject = Object.freeze({ status: "aborted" });

/** An output of a running cell, from `Module.leanpyterEmit`. */
export type Output =
  | { readonly type: "stream"; readonly name: "stdout" | "stderr"; readonly text: string }
  | ({ readonly type: "error" } & ErrorFields);

/** Reads an output, or `undefined` for text that is not one. */
export const parseOutput = (text: string): Output | undefined => {
  try {
    const o = parseObject(text, "output");
    if (
      o["type"] === "stream" &&
      (o["name"] === "stdout" || o["name"] === "stderr") &&
      typeof o["text"] === "string"
    ) {
      return { type: "stream", name: o["name"], text: o["text"] };
    }
    const traceback = o["traceback"];
    if (
      o["type"] === "error" &&
      typeof o["ename"] === "string" &&
      typeof o["evalue"] === "string" &&
      Array.isArray(traceback) &&
      traceback.every((line) => typeof line === "string")
    ) {
      return { type: "error", ename: o["ename"], evalue: o["evalue"], traceback };
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/** A reply of `leanpyter_web_call`. */
export type CallReply =
  | { readonly ok: true; readonly content: JsonObject; readonly metadata: JsonObject }
  | { readonly ok: false; readonly error: string };

/** Reads a reply: `{"content", "metadata"?}` or `{"kernelError"}`. */
export const parseCallReply = (text: string): CallReply => {
  try {
    const o = parseObject(text, "reply");
    if (typeof o["kernelError"] === "string") return { ok: false, error: o["kernelError"] };
    const content = o["content"];
    const metadata = o["metadata"];
    return isObject(content)
      ? { ok: true, content, metadata: isObject(metadata) ? metadata : {} }
      : { ok: false, error: `the kernel sent a reply without content: ${text.slice(0, 200)}` };
  } catch (error) {
    return { ok: false, error: `the kernel sent an unreadable reply: ${String(error)}` };
  }
};

/** The module an execute reply says is missing, from `metadata.leanpyter.missingModule`. */
export const missingModule = (metadata: JsonObject): string | undefined => {
  const leanpyter = metadata["leanpyter"];
  const missing = isObject(leanpyter) ? leanpyter["missingModule"] : undefined;
  return typeof missing === "string" ? missing : undefined;
};
