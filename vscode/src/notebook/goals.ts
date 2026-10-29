/**
 * The Lean Goals view: the tactic goals at the cursor of a Lean cell, a small
 * version of the Lean 4 extension's infoview.  The kernel is asked with
 * `inspect_request` once the cursor rests, and not while cells run.
 */
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { replyGoals } from "../jupyter/editing.ts";
import type { GoalViewState } from "../jupyter/goals.ts";
import { cellLanguage } from "./controller.ts";
import { codeAt, type EditingRequest, type Unanswered } from "./editing.ts";

/** The identifier of the view, contributed in _package.json_. */
export const goalViewId = "leanpyter.goals";

/** How long the cursor must rest before the goals are requested. */
const debounceMs = 150;

/** The goal view. */
export interface GoalView extends vscode.Disposable {
  /** Requests the goals at the cursor again, e.g. after cells ran. */
  readonly refresh: () => void;
  /** What the view shows. */
  readonly state: () => GoalViewState;
}

/** Whether the setting enables the view. */
const enabled = (): boolean =>
  vscode.workspace.getConfiguration("leanpyter").get<boolean>("goalView.enabled", true);

/** Whether a document is a Lean cell. */
const isLeanCell = (document: vscode.TextDocument): boolean =>
  document.uri.scheme === "vscode-notebook-cell" && document.languageId === cellLanguage;

/** A state showing a message. */
const message = (text: string): GoalViewState => ({ kind: "message", text });

/** The message shown when the kernel did not answer. */
const unanswered: Readonly<Record<Unanswered, string>> = {
  "no kernel": "The notebook has no Lean kernel.",
  busy: "Waiting for the running cells.",
  cancelled: "",
  failed: "The kernel did not answer in time.",
};

/** The view's page; its script is bundled from _src/webview/goals.ts_. */
const page = (webview: vscode.Webview, script: vscode.Uri): string => {
  const nonce = randomBytes(16).toString("base64");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Lean Goals</title>
<style nonce="${nonce}">
body { color: var(--vscode-foreground); padding: 0 12px; }
.goal { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); white-space: pre-wrap; padding: 6px 0; border-top: 1px solid var(--vscode-panel-border); }
.case { color: var(--vscode-descriptionForeground); }
.target { margin-top: 2px; }
.message { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<main id="goals"></main>
<script nonce="${nonce}" src="${webview.asWebviewUri(script)}"></script>
</body>
</html>`;
};

/** Creates the goal view. */
export const goalView = (extensionUri: vscode.Uri, request: EditingRequest): GoalView => {
  const scripts = vscode.Uri.joinPath(extensionUri, "dist", "webview");
  const view: { current?: vscode.WebviewView } = {};
  let state = message("Place the cursor in a Lean cell.");
  let generation = 0;
  let timer: NodeJS.Timeout | undefined;

  const show = (next: GoalViewState): void => {
    state = next;
    void view.current?.webview.postMessage(next);
  };
  const update = async (): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    if (!view.current?.visible || !enabled()) return;
    if (editor === undefined || !isLeanCell(editor.document)) {
      show(message("Place the cursor in a Lean cell."));
      return;
    }
    const current = ++generation;
    const content = { ...codeAt(editor.document, editor.selection.active), detail_level: 0 };
    const reply = await request(editor.document, "inspect_request", content);
    if (current !== generation) return;
    if (typeof reply === "string") {
      show(message(unanswered[reply]));
      return;
    }
    const goals = replyGoals(reply);
    show(
      goals === undefined ? message("No tactic goals at the cursor.") : { kind: "goals", goals },
    );
  };
  const refresh = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => void update(), debounceMs);
  };

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView: (webviewView) => {
      view.current = webviewView;
      webviewView.webview.options = { enableScripts: true, localResourceRoots: [scripts] };
      webviewView.webview.html = page(
        webviewView.webview,
        vscode.Uri.joinPath(scripts, "goals.js"),
      );
      // The page asks for the state once its script runs, also after being reloaded.
      webviewView.webview.onDidReceiveMessage(() => {
        void webviewView.webview.postMessage(state);
        refresh();
      });
      webviewView.onDidChangeVisibility(refresh);
      webviewView.onDidDispose(() => {
        if (view.current === webviewView) view.current = undefined;
      });
    },
  };
  const subscriptions = [
    vscode.window.registerWebviewViewProvider(goalViewId, provider),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (isLeanCell(e.textEditor.document)) refresh();
    }),
    vscode.window.onDidChangeActiveTextEditor(refresh),
  ];
  return {
    refresh,
    state: () => state,
    dispose: () => {
      clearTimeout(timer);
      subscriptions.forEach((s) => s.dispose());
    },
  };
};
