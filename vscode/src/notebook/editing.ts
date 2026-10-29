/**
 * Completion and hover in Lean cells, answered by the notebook's kernel with
 * `complete_request` and `inspect_request`.
 */
import * as vscode from "vscode";
import { serialized, withTimeout } from "../jupyter/async.ts";
import { replyCompletions, replyMarkdown } from "../jupyter/editing.ts";
import { codePointOffset, utf16Offset } from "../jupyter/offsets.ts";
import type { Kernel } from "../jupyter/session.ts";
import type { JsonObject } from "../jupyter/wire.ts";
import { cellLanguage } from "./controller.ts";

/** Lean cells of notebooks. */
export const cellSelector: vscode.DocumentSelector = {
  scheme: "vscode-notebook-cell",
  language: cellLanguage,
};

/**
 * How long to wait for an editing reply.  The kernel gives up after three
 * seconds and answers with no result; the rest is a margin for the reply.
 */
export const editingTimeoutMs = 3_500;

/**
 * Finds the kernel of the notebook holding a cell: `undefined` if it has
 * none, `"busy"` while cells run, since requests would wait behind them.
 */
export type CellKernel = (document: vscode.TextDocument) => Promise<Kernel | "busy" | undefined>;

/** Why an editing request has no reply. */
export type Unanswered = "no kernel" | "busy" | "cancelled" | "failed";

/** Sends an editing request about a cell; its reply content, or why there is none. */
export type EditingRequest = (
  document: vscode.TextDocument,
  msgType: string,
  content: JsonObject,
  token?: vscode.CancellationToken,
) => Promise<JsonObject | Unanswered>;

/**
 * Sends editing requests one at a time, since the kernel answers them in
 * turn; a request cancelled while it waits is not sent.
 */
export const editingRequests = (cellKernel: CellKernel): EditingRequest =>
  serialized(async (document, msgType, content, token) => {
    if (token?.isCancellationRequested) return "cancelled";
    const kernel = await cellKernel(document);
    if (kernel === undefined) return "no kernel";
    if (kernel === "busy") return kernel;
    const request = kernel.request("shell", msgType, content);
    const reply = await withTimeout(request.reply, editingTimeoutMs).catch(() => undefined);
    return reply === undefined ? "failed" : reply.content;
  });

/** The code and cursor of a request about a position in a cell, the cursor in code points. */
export const codeAt = (
  document: vscode.TextDocument,
  position: vscode.Position,
): { readonly code: string; readonly cursor_pos: number } => {
  const code = document.getText();
  return { code, cursor_pos: codePointOffset(code, document.offsetAt(position)) };
};

/** The position of a code point offset into a cell. */
const toPosition = (document: vscode.TextDocument, codePoints: number): vscode.Position =>
  document.positionAt(utf16Offset(document.getText(), codePoints));

/** The VS Code kind of an LSP `CompletionItemKind`, which counts from 1. */
const completionKind = (kind: number | undefined): vscode.CompletionItemKind | undefined =>
  kind !== undefined && kind >= 1 && kind <= 25 ? kind - 1 : undefined;

/** Completes identifiers and tactics with the kernel's candidates, in its order. */
export const completionProvider = (request: EditingRequest): vscode.CompletionItemProvider => ({
  provideCompletionItems: async (document, position, token) => {
    const content = codeAt(document, position);
    const reply = await request(document, "complete_request", content, token);
    if (typeof reply === "string" || reply["status"] !== "ok") return undefined;
    const { candidates, start, end } = replyCompletions(reply, content.cursor_pos);
    const range = new vscode.Range(toPosition(document, start), toPosition(document, end));
    return candidates.map(({ label, kind, detail }, i) => {
      const item = new vscode.CompletionItem(label, completionKind(kind));
      item.range = range;
      item.sortText = String(i).padStart(4, "0");
      if (detail !== undefined) item.detail = detail;
      return item;
    });
  },
});

/** Shows the kernel's inspection, with the goals in a tactic proof, as a hover. */
export const hoverProvider = (request: EditingRequest): vscode.HoverProvider => ({
  provideHover: async (document, position, token) => {
    const content = { ...codeAt(document, position), detail_level: 0 };
    const reply = await request(document, "inspect_request", content, token);
    const markdown = typeof reply === "string" ? undefined : replyMarkdown(reply);
    return markdown === undefined
      ? undefined
      : new vscode.Hover(
          new vscode.MarkdownString(markdown),
          document.getWordRangeAtPosition(position),
        );
  },
});
