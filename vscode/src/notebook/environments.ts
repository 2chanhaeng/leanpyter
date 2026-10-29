/**
 * Choosing the environment the next cell continues from, with the kernel's
 * `%env` magic.  The magics run outside any cell and are not stored in the
 * kernel's history.
 */
import * as vscode from "vscode";
import type { Kernel } from "../jupyter/session.ts";
import type { NotebookKernel } from "./notebookKernel.ts";

/** The execution counts listed by `%env`, e.g. `stored environments after executions: 1, 3`. */
export const parseEnvironments = (text: string): readonly number[] =>
  /stored environments after executions: ([\d, ]+)/
    .exec(text)?.[1]
    ?.split(",")
    .map((n) => Number(n.trim())) ?? [];

/** Runs a magic outside the notebook's cells; its stdout, or its error. */
const runMagic = async (kernel: Kernel, code: string): Promise<{ ok: boolean; text: string }> => {
  const stdout: string[] = [];
  const request = kernel.request(
    "shell",
    "execute_request",
    { code, silent: false, store_history: false, allow_stdin: false, stop_on_error: false },
    (m) => {
      if (m.header.msg_type === "stream" && m.content["name"] === "stdout") {
        stdout.push(String(m.content["text"] ?? ""));
      }
    },
  );
  const [reply] = await Promise.all([request.reply, request.idle]);
  const ok = reply.content["status"] === "ok";
  return { ok, text: (ok ? stdout.join("") : String(reply.content["evalue"] ?? "")).trim() };
};

/** The first line of a cell's source, to recognize it in a list. */
const firstLine = (cell: vscode.NotebookCell | undefined): string | undefined =>
  cell?.document.lineAt(0).text.trim() || undefined;

/** Lets the user pick a stored environment and makes the kernel continue from it. */
export const selectEnvironment = async (
  notebook: vscode.NotebookDocument,
  notebookKernel: NotebookKernel,
): Promise<void> => {
  const executed = notebook.getCells().filter((c) => c.executionSummary?.executionOrder);
  if (notebookKernel.busy()) {
    void vscode.window.showInformationMessage("Wait until the running cells finish.");
    return;
  }
  // Without executions there is nothing stored, and the kernel's startup
  // notices are left for the first cell.
  const kernel = executed.length > 0 ? await notebookKernel.kernel() : undefined;
  const counts =
    kernel === undefined ? [] : parseEnvironments((await runMagic(kernel, "%env")).text);
  if (kernel === undefined || counts.length === 0) {
    void vscode.window.showInformationMessage("No environments are stored yet.");
    return;
  }
  const cellOf = (n: number) => executed.find((c) => c.executionSummary?.executionOrder === n);
  const picked = await vscode.window.showQuickPick(
    counts.toReversed().map((count) => ({
      label: `[${count}]`,
      description: firstLine(cellOf(count)),
      count,
    })),
    { title: "Continue from the environment left by execution", placeHolder: "Execution count" },
  );
  if (picked === undefined) return;
  const result = await runMagic(kernel, `%env ${picked.count}`);
  void (result.ok ? vscode.window.showInformationMessage : vscode.window.showErrorMessage)(
    result.text,
  );
};
