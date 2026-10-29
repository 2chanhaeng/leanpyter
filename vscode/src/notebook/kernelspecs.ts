/**
 * Which kernelspecs get a controller: the one the `leanpyter.kernelspec`
 * setting names, else every Lean kernelspec in the Jupyter data directories.
 */
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  findKernelspecs,
  jupyterPath,
  leanKernelspecs,
  leanLanguage,
  readKernelspec,
  type Kernelspec,
} from "../jupyter/kernelspec.ts";
import { notebookType } from "./controller.ts";
import type { Log } from "./notebookKernel.ts";

/** Shown when no Lean kernelspec exists while a Lean notebook is open. */
export const noKernelspecMessage =
  "No Lean 4 kernelspec was found. Run `mise run install-kernel` in the leanpyter " +
  "repository, then “Leanpyter: Refresh Kernelspecs”.";

/** Expands a leading `~` to the home directory. */
const expandHome = (p: string): string =>
  p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;

/** The kernelspec directory named by the setting, if any. */
const configuredDir = (): string | undefined => {
  const setting = vscode.workspace.getConfiguration("leanpyter").get<string>("kernelspec", "");
  return setting.trim() === "" ? undefined : expandHome(setting.trim());
};

/** The kernelspecs to offer controllers for. */
export const kernelspecs = async (log: Log): Promise<readonly Kernelspec[]> => {
  const dir = configuredDir();
  if (dir !== undefined) {
    try {
      return [await readKernelspec(dir)];
    } catch (error) {
      log(`leanpyter.kernelspec: ${(error as Error).message}`);
      void vscode.window.showErrorMessage(
        `The setting leanpyter.kernelspec names no kernelspec: ${dir}`,
      );
      return [];
    }
  }
  const dirs = jupyterPath(process.env, process.platform, os.homedir());
  const found = leanKernelspecs(await findKernelspecs(dirs));
  log(`Lean kernelspecs in ${dirs.join(", ")}: ${found.map((s) => s.dir).join(", ") || "none"}`);
  return found;
};

/** Whether a notebook was saved with a Lean kernel or language. */
export const isLeanNotebook = (notebook: vscode.NotebookDocument): boolean => {
  if (notebook.notebookType !== notebookType) return false;
  const metadata = (notebook.metadata["metadata"] ?? {}) as {
    kernelspec?: { language?: unknown };
    language_info?: { name?: unknown };
  };
  return (
    metadata.kernelspec?.language === leanLanguage || metadata.language_info?.name === leanLanguage
  );
};
