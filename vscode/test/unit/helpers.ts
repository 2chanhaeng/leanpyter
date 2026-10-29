import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

/** Directory holding the executables built by `lake build`. */
export const binDir = path.resolve(import.meta.dirname, "../../../.lake/build/bin");

/** A server started from `binDir` with the endpoint it printed. */
export interface Server {
  readonly process: ChildProcessWithoutNullStreams;
  readonly endpoint: string;
}

/** Starts one of the test servers; it prints its endpoint on the first line. */
export const startServer = async (name: string, args: readonly string[]): Promise<Server> => {
  const child = spawn(path.join(binDir, name), args);
  const [line] = await createInterface({ input: child.stdout })
    [Symbol.asyncIterator]()
    .next()
    .then((r) => [r.value as string]);
  return { process: child, endpoint: line!.trim() };
};

/**
 * Writes a kernelspec for the freshly built kernel into a temporary
 * directory; remove it with `removeTestKernelspec`, as it holds a copy of
 * the kernel executable.
 */
export const writeTestKernelspec = async (): Promise<string> => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "leanpyter-spec-")), "leanpyter");
  await promisify(execFile)(path.join(binDir, "leanpyter"), ["--write-kernelspec", dir]);
  return dir;
};

/** Removes a kernelspec written by `writeTestKernelspec`. */
export const removeTestKernelspec = (dir: string): Promise<void> =>
  fs.rm(path.dirname(dir), { recursive: true, force: true });
