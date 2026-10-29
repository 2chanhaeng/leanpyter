/** Turning IOPub messages into notebook cell outputs. */
import * as vscode from "vscode";
import { serialized } from "../jupyter/async.ts";
import type { JsonObject, Message } from "../jupyter/wire.ts";

/** The output item of one MIME bundle entry; binary images arrive base64-encoded. */
const mimeItem = (mime: string, value: unknown): vscode.NotebookCellOutputItem =>
  typeof value !== "string"
    ? vscode.NotebookCellOutputItem.json(value, mime)
    : mime.startsWith("image/") && mime !== "image/svg+xml"
      ? new vscode.NotebookCellOutputItem(Buffer.from(value, "base64"), mime)
      : vscode.NotebookCellOutputItem.text(value, mime);

/** The output of a `display_data` or `execute_result` MIME bundle. */
export const bundleOutput = (content: JsonObject): vscode.NotebookCellOutput => {
  const data = (content["data"] ?? {}) as JsonObject;
  const metadata = (content["metadata"] ?? {}) as JsonObject;
  return new vscode.NotebookCellOutput(
    Object.entries(data).map(([mime, value]) => mimeItem(mime, value)),
    { ...metadata },
  );
};

/** The output of an `error` message or reply. */
export const errorOutput = (content: JsonObject): vscode.NotebookCellOutput => {
  const traceback = Array.isArray(content["traceback"]) ? content["traceback"] : [];
  return new vscode.NotebookCellOutput([
    vscode.NotebookCellOutputItem.error({
      name: String(content["ename"] ?? "Error"),
      message: String(content["evalue"] ?? ""),
      stack: traceback.join("\n"),
    }),
  ]);
};

/** An error output for a failure of the client itself, such as a kernel that exited. */
export const clientErrorOutput = (error: unknown): vscode.NotebookCellOutput =>
  errorOutput({
    ename: "leanpyter",
    evalue: error instanceof Error ? error.message : String(error),
  });

/** The output item of a stream's text. */
const streamItem = (name: unknown, text: string): vscode.NotebookCellOutputItem =>
  name === "stderr"
    ? vscode.NotebookCellOutputItem.stderr(text)
    : vscode.NotebookCellOutputItem.stdout(text);

/** Writes the outputs of one cell execution. */
export interface OutputWriter {
  /** Applies an IOPub message caused by the execution. */
  readonly write: (m: Message) => void;
  /** Resolves once every output written so far is shown. */
  readonly flush: () => Promise<void>;
}

/**
 * An output writer for an execution.  Consecutive stream messages of the same
 * name extend one output, and `clear_output` with `wait` clears the outputs
 * when the next one arrives.  Updates are applied in order.
 */
export const outputWriter = (execution: vscode.NotebookCellExecution): OutputWriter => {
  const state: {
    stream?: { name: unknown; output: vscode.NotebookCellOutput };
    clearOnNext: boolean;
  } = { clearOnNext: false };
  const apply = serialized(async (m: Message): Promise<void> => {
    const { msg_type: type } = m.header;
    if (type === "execute_input") {
      const count = m.content["execution_count"];
      if (typeof count === "number") execution.executionOrder = count;
      return;
    }
    if (type === "clear_output") {
      if (m.content["wait"] === true) state.clearOnNext = true;
      else {
        state.stream = undefined;
        await execution.clearOutput();
      }
      return;
    }
    if (!["stream", "display_data", "execute_result", "error"].includes(type)) return;
    if (state.clearOnNext) {
      state.clearOnNext = false;
      state.stream = undefined;
      await execution.clearOutput();
    }
    if (type === "stream") {
      const name = m.content["name"];
      const item = streamItem(name, String(m.content["text"] ?? ""));
      const { stream } = state;
      if (stream !== undefined && stream.name === name) {
        await execution.appendOutputItems(item, stream.output);
        return;
      }
      const output = new vscode.NotebookCellOutput([item]);
      state.stream = { name, output };
      await execution.appendOutput(output);
      return;
    }
    state.stream = undefined;
    await execution.appendOutput(
      type === "error" ? errorOutput(m.content) : bundleOutput(m.content),
    );
  });
  let last: Promise<void> = Promise.resolve();
  return {
    write: (m) => {
      last = apply(m).catch(() => undefined);
    },
    flush: () => last,
  };
};
