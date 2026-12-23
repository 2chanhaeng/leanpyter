/**
 * The libraries a cell imports, read from its module header before it runs,
 * so their packs can load first.  This is a best effort: an import it misses
 * fails with `metadata.leanpyter.missingModule`, and the kernel then loads
 * that library and runs the cell again.
 */
import { libraryOf } from "./bundle/packs.ts";

/** Words of a module header other than module names. */
const HEADER_KEYWORDS = new Set([
  "module",
  "prelude",
  "public",
  "private",
  "meta",
  "import",
  "all",
]);

/** Modifiers that may come before `import`. */
const IMPORT_MODIFIERS = new Set(["public", "private", "meta"]);

/** A header token: a guillemet-quoted or plain identifier with dots, or any other character. */
const TOKEN_PATTERN = /(?:«[^»]*»|[^\s.«]+)(?:\.(?:«[^»]*»|[^\s.«]+))*|\S/gu;

/** The cell's code without a leading magic line, as `Magic.split` treats it. */
export const withoutMagic = (code: string): string => {
  const lines = code.split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  return first >= 0 && lines[first]!.trim().startsWith("%")
    ? [...lines.slice(0, first), "", ...lines.slice(first + 1)].join("\n")
    : code;
};

/** Code with `--` and nested `/- -/` comments replaced by spaces. */
export const withoutComments = (code: string): string => {
  let out = "";
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const two = code.slice(i, i + 2);
    if (two === "/-") {
      depth++;
      i++;
      out += "  ";
    } else if (depth > 0 && two === "-/") {
      depth--;
      i++;
      out += "  ";
    } else if (depth === 0 && two === "--") {
      const end = code.indexOf("\n", i);
      i = end < 0 ? code.length : end - 1;
      out += " ";
    } else {
      out += depth > 0 && code[i] !== "\n" ? " " : code[i];
    }
  }
  return out;
};

/** The modules a cell's header imports, in order. */
export const headerImports = (code: string): readonly string[] => {
  const tokens = withoutComments(withoutMagic(code)).match(TOKEN_PATTERN) ?? [];
  const modules: string[] = [];
  let i = tokens[0] === "module" ? 1 : 0;
  if (tokens[i] === "prelude") i++;
  for (;;) {
    while (IMPORT_MODIFIERS.has(tokens[i] ?? "")) i++;
    if (tokens[i] !== "import") break;
    i++;
    if (tokens[i] === "all") i++;
    const name = tokens[i];
    if (name === undefined || HEADER_KEYWORDS.has(name) || !/^[«\p{L}_]/u.test(name)) break;
    modules.push(name);
    i++;
  }
  return modules;
};

/** The top-level libraries of a cell's imports, without repeats. */
export const headerLibraries = (code: string): readonly string[] => [
  ...new Set(headerImports(code).map(libraryOf)),
];
