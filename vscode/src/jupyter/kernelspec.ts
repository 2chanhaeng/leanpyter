/**
 * Kernelspecs: a directory holding `kernel.json`, which tells how to start a
 * kernel.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** A kernelspec read from its directory. */
export interface Kernelspec {
  /** The directory name, which Jupyter uses as the kernel name. */
  readonly name: string;
  readonly dir: string;
  readonly argv: readonly string[];
  readonly displayName: string;
  readonly language: string;
  readonly env: Readonly<Record<string, string>>;
  readonly interruptMode: "signal" | "message";
}

/** Whether a value is an array of strings. */
const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/** The string-valued entries of an object. */
const stringEntries = (value: unknown): Readonly<Record<string, string>> =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {};

/** Parses the contents of `kernel.json` found in `dir`. */
export const parseKernelspec = (dir: string, json: unknown): Kernelspec => {
  const spec = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  const { argv, display_name: displayName, language, interrupt_mode: interruptMode } = spec;
  if (!isStringArray(argv) || argv.length === 0) {
    throw new Error(`${dir}: kernel.json has no argv`);
  }
  return {
    name: path.basename(dir),
    dir,
    argv,
    displayName: typeof displayName === "string" ? displayName : path.basename(dir),
    language: typeof language === "string" ? language : "",
    env: stringEntries(spec["env"]),
    interruptMode: interruptMode === "message" ? "message" : "signal",
  };
};

/** Reads the kernelspec in `dir`. */
export const readKernelspec = async (dir: string): Promise<Kernelspec> =>
  parseKernelspec(dir, JSON.parse(await fs.readFile(path.join(dir, "kernel.json"), "utf8")));

/** The command line of a kernel, with `{connection_file}` and `{resource_dir}` filled in. */
export const kernelArgv = (spec: Kernelspec, connectionFile: string): readonly string[] =>
  spec.argv.map((arg) =>
    arg.replaceAll("{connection_file}", connectionFile).replaceAll("{resource_dir}", spec.dir),
  );

/**
 * Expands `$NAME` and `${NAME}` from `base`, leaving unknown names as they
 * are, like jupyter_client.
 */
export const expandVariables = (value: string, base: NodeJS.ProcessEnv): string =>
  value.replace(/\$(?:\{(\w+)\}|(\w+))/g, (match, braced?: string, bare?: string) => {
    const name = braced ?? bare;
    return (name === undefined ? undefined : base[name]) ?? match;
  });

/** The environment of a kernel process: `base` with the kernelspec's variables. */
export const kernelEnv = (spec: Kernelspec, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...base,
  ...Object.fromEntries(
    Object.entries(spec.env).map(([name, value]) => [name, expandVariables(value, base)]),
  ),
});

/** Jupyter's user data directory, as `jupyter --data-dir` reports it. */
export const userDataDir = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string =>
  env["JUPYTER_DATA_DIR"] ||
  (platform === "darwin"
    ? path.join(home, "Library", "Jupyter")
    : path.join(env["XDG_DATA_HOME"] || path.join(home, ".local", "share"), "jupyter"));
