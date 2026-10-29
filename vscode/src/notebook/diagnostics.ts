/**
 * Marks the Lean messages of executed cells in the cell editors and the
 * Problems view.  A cell's diagnostics are cleared when it is edited.
 */
import * as vscode from "vscode";
import {
  replyDiagnostics,
  type CellPosition,
  type KernelDiagnostic,
  type Severity,
} from "../jupyter/diagnostics.ts";
import { utf16Offset } from "../jupyter/offsets.ts";
import type { Message } from "../jupyter/wire.ts";

/** The VS Code severity of a kernel severity. */
const severities: Readonly<Record<Severity, vscode.DiagnosticSeverity>> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
};

/** A cell position in a document, clamped to its lines. */
const toPosition = (document: vscode.TextDocument, p: CellPosition): vscode.Position => {
  const line = Math.min(p.line, document.lineCount - 1);
  return new vscode.Position(line, utf16Offset(document.lineAt(line).text, p.column));
};

/** A kernel diagnostic in a cell document. */
export const toDiagnostic = (
  document: vscode.TextDocument,
  d: KernelDiagnostic,
): vscode.Diagnostic => {
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(toPosition(document, d.start), toPosition(document, d.end)),
    d.message,
    severities[d.severity],
  );
  diagnostic.source = "leanpyter";
  return diagnostic;
};

/** The diagnostics of executed cells. */
export interface CellDiagnostics extends vscode.Disposable {
  /**
   * Shows the diagnostics of a cell's execute reply, or clears them without
   * one.  They are dropped if the cell changed since `code` was sent.
   */
  readonly update: (cell: vscode.NotebookCell, reply: Message | undefined, code: string) => void;
}

/** Creates the diagnostic collection of executed cells. */
export const cellDiagnostics = (): CellDiagnostics => {
  const collection = vscode.languages.createDiagnosticCollection("leanpyter");
  const clear = (uri: vscode.Uri): void => collection.delete(uri);
  const subscriptions = [
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0 && collection.has(e.document.uri)) clear(e.document.uri);
    }),
    vscode.workspace.onDidChangeNotebookDocument((e) =>
      e.contentChanges.flatMap((c) => c.removedCells).forEach((cell) => clear(cell.document.uri)),
    ),
    vscode.workspace.onDidCloseNotebookDocument((notebook) =>
      notebook.getCells().forEach((cell) => clear(cell.document.uri)),
    ),
  ];
  return {
    update: (cell, reply, code) => {
      const { document } = cell;
      const current = reply !== undefined && document.getText() === code;
      collection.set(
        document.uri,
        current ? replyDiagnostics(reply.metadata).map((d) => toDiagnostic(document, d)) : [],
      );
    },
    dispose: () => {
      subscriptions.forEach((s) => s.dispose());
      collection.dispose();
    },
  };
};
