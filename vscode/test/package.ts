/**
 * Runs the integration tests against the packaged extension.  The _.vsix_ is
 * installed into a fresh profile without other extensions and loaded like
 * any installed extension, next to an empty development extension that
 * only hosts the tests.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  downloadAndUnzipVSCode,
  resolveCliPathFromVSCodeExecutablePath,
} from "@vscode/test-electron";

/** The extension's directory. */
const root = path.resolve(import.meta.dirname, "..");

/** Runs a command, failing if it fails. */
const run = (command: string, args: readonly string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)),
    );
  });

/** Reads a JSON file of the extension. */
const readJson = async (file: string): Promise<Record<string, unknown>> =>
  JSON.parse(await fs.readFile(path.join(root, file), "utf8"));

const { name, version } = await readJson("package.json");
const config = await readJson(".vscode-test.json");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "leanpyter-package-"));
try {
  const profile = [
    `--extensions-dir=${path.join(temp, "extensions")}`,
    `--user-data-dir=${path.join(temp, "user-data")}`,
  ];
  const code = await downloadAndUnzipVSCode(String(config["version"]));
  const vsix = path.join(root, `${name}-${version}.vsix`);
  await run(resolveCliPathFromVSCodeExecutablePath(code), [
    ...profile,
    "--install-extension",
    vsix,
  ]);

  const host = path.join(temp, "host");
  await fs.mkdir(host);
  await fs.writeFile(
    path.join(host, "package.json"),
    JSON.stringify({
      name: "leanpyter-test-host",
      publisher: "leanpyter",
      version: "0.0.0",
      engines: { vscode: "*" },
    }),
  );
  // The CLI resolves @vscode/test-electron and the test files from the
  // configuration's directory.
  const packageConfig = path.join(root, "out", "vscode-test.package.json");
  await fs.writeFile(
    packageConfig,
    JSON.stringify({
      ...config,
      files: "integration/**/*.test.cjs",
      extensionDevelopmentPath: host,
      launchArgs: profile,
      mocha: {
        ...(config["mocha"] as object),
        require: ["./integration/setup.cjs"],
      },
      env: { LEANPYTER_TEST_KERNEL: path.resolve(root, "../.lake/build/bin/leanpyter") },
    }),
  );
  await run(path.join(root, "node_modules/.bin/vscode-test"), ["--config", packageConfig]);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
  await fs.rm(path.join(root, "out", "vscode-test.package.json"), { force: true });
}
