/**
 * Global setup of the integration tests: a kernelspec for the freshly built
 * kernel, selected with the `leanpyter.kernelspec` setting so that kernels
 * installed on the machine are not used.  The kernelspec is written under
 * _out/_, which the next build of the tests clears, since the runner skips
 * the teardown when tests fail.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { extensionId } from "./notebook.ts";

/** The directory holding the test kernelspec. */
let root: string | undefined;

/**
 * The built kernel: `LEANPYTER_TEST_KERNEL`, set when the tests run against
 * the installed package, else the one next to the extension's sources.
 */
const kernelPath = (extension: vscode.Extension<unknown>): string =>
  process.env["LEANPYTER_TEST_KERNEL"] ??
  path.resolve(extension.extensionPath, "../.lake/build/bin/leanpyter");

/** Writes the kernelspec and makes the extension use it. */
export const mochaGlobalSetup = async (): Promise<void> => {
  const extension = vscode.extensions.getExtension(extensionId);
  if (extension === undefined) throw new Error(`${extensionId} is not installed`);
  const kernel = kernelPath(extension);
  root = await fs.mkdtemp(path.join(__dirname, "..", "kernelspec-"));
  const dir = path.join(root, "leanpyter");
  await promisify(execFile)(kernel, ["--write-kernelspec", dir]);
  await vscode.workspace
    .getConfiguration("leanpyter")
    .update("kernelspec", dir, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand("leanpyter.refreshKernelspecs");
};

/** Removes the kernelspec and the setting. */
export const mochaGlobalTeardown = async (): Promise<void> => {
  await vscode.workspace
    .getConfiguration("leanpyter")
    .update("kernelspec", undefined, vscode.ConfigurationTarget.Global);
  if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
};
