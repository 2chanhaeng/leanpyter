/** Reading the kernel's `complete_reply` and `inspect_reply`. */
import { goalsMime, type Goal, type Hypothesis } from "./goals.ts";
import type { JsonObject } from "./wire.ts";

/** A completion candidate. */
export interface Candidate {
  readonly label: string;
  /** The LSP `CompletionItemKind`, from 1 for text to 25 for type parameters. */
  readonly kind?: number;
  /** The candidate's type. */
  readonly detail?: string;
}

/** The candidates of a `complete_reply` and the code point range they replace. */
export interface Completions {
  readonly candidates: readonly Candidate[];
  readonly start: number;
  readonly end: number;
}

/** Whether a value is an object. */
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The completions of a `complete_reply`, with the kind and type the kernel
 * describes in `metadata.leanpyter.items`.
 */
export const replyCompletions = (content: JsonObject, cursor: number): Completions => {
  const matches = Array.isArray(content["matches"])
    ? content["matches"].filter((m): m is string => typeof m === "string")
    : [];
  const metadata = isObject(content["metadata"]) ? content["metadata"] : {};
  const leanpyter = isObject(metadata["leanpyter"]) ? metadata["leanpyter"] : {};
  const items = Array.isArray(leanpyter["items"]) ? leanpyter["items"].filter(isObject) : [];
  const described = new Map(items.map((item) => [item["label"], item]));
  const position = (name: string): number => {
    const value = content[name];
    return Number.isInteger(value) ? Number(value) : cursor;
  };
  return {
    candidates: matches.map((label) => {
      const item = described.get(label) ?? {};
      return {
        label,
        ...(typeof item["kind"] === "number" ? { kind: item["kind"] } : {}),
        ...(typeof item["detail"] === "string" ? { detail: item["detail"] } : {}),
      };
    }),
    start: position("cursor_start"),
    end: position("cursor_end"),
  };
};

/** The data of a successful `inspect_reply` that found something. */
const inspectData = (content: JsonObject): JsonObject =>
  content["status"] === "ok" && content["found"] === true && isObject(content["data"])
    ? content["data"]
    : {};

/** The Markdown of an `inspect_reply`, if it found anything. */
export const replyMarkdown = (content: JsonObject): string | undefined => {
  const data = inspectData(content);
  const markdown = data["text/markdown"];
  const plain = data["text/plain"];
  return typeof markdown === "string"
    ? markdown
    : typeof plain === "string"
      ? `\`\`\`\n${plain}\n\`\`\``
      : undefined;
};

/** Whether a value is a list of strings. */
const isStrings = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/** Whether a value is a string or `null`. */
const isOptionalString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** Whether a value is a hypothesis. */
const isHypothesis = (value: unknown): value is Hypothesis =>
  isObject(value) &&
  isStrings(value["names"]) &&
  typeof value["type"] === "string" &&
  isOptionalString(value["value"]);

/** Whether a value is a goal. */
const isGoal = (value: unknown): value is Goal =>
  isObject(value) &&
  isOptionalString(value["name"]) &&
  Array.isArray(value["hypotheses"]) &&
  value["hypotheses"].every(isHypothesis) &&
  typeof value["prefix"] === "string" &&
  typeof value["target"] === "string";

/**
 * The goals of an `inspect_reply`: `undefined` outside a tactic proof, and
 * empty when no goals are left.
 */
export const replyGoals = (content: JsonObject): readonly Goal[] | undefined => {
  const goals = inspectData(content)[goalsMime];
  const list = isObject(goals) ? goals["goals"] : undefined;
  return Array.isArray(list) ? list.filter(isGoal) : undefined;
};
