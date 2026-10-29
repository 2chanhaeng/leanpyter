/**
 * Diagnostics that the kernel attaches to an `execute_reply` under
 * `metadata.leanpyter.diagnostics`: the cell's Lean messages with their
 * positions.  Lines and columns start at 0 and columns count code points.
 */
import type { JsonObject } from "./wire.ts";

/** How severe a diagnostic is. */
export type Severity = "error" | "warning" | "information";

/** A position in a cell. */
export interface CellPosition {
  readonly line: number;
  /** Code points from the start of the line. */
  readonly column: number;
}

/** A Lean message of a cell. */
export interface KernelDiagnostic {
  readonly severity: Severity;
  readonly start: CellPosition;
  readonly end: CellPosition;
  readonly message: string;
}

/** Whether a value is a natural number. */
const isNat = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

/** Whether a value is a cell position. */
const isPosition = (value: unknown): value is CellPosition =>
  typeof value === "object" &&
  value !== null &&
  isNat((value as CellPosition).line) &&
  isNat((value as CellPosition).column);

/** Whether a value is a diagnostic. */
const isDiagnostic = (value: unknown): value is KernelDiagnostic => {
  const d = value as Partial<KernelDiagnostic> | null;
  return (
    typeof d === "object" &&
    d !== null &&
    ["error", "warning", "information"].includes(d.severity as string) &&
    isPosition(d.start) &&
    isPosition(d.end) &&
    typeof d.message === "string"
  );
};

/** The well-formed diagnostics of an execute reply's metadata. */
export const replyDiagnostics = (metadata: JsonObject): readonly KernelDiagnostic[] => {
  const diagnostics = (metadata["leanpyter"] as { diagnostics?: unknown } | undefined)?.diagnostics;
  return Array.isArray(diagnostics) ? diagnostics.filter(isDiagnostic) : [];
};

/** The UTF-16 offset, as VS Code counts columns, of a code point offset in a line. */
export const utf16Column = (line: string, codePoints: number): number =>
  Array.from(line).slice(0, codePoints).join("").length;
