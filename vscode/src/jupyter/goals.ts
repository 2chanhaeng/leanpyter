/**
 * Tactic goals as the kernel sends them in `inspect_reply` under
 * `application/vnd.leanpyter.goals+json`, and what the goal view shows.
 * Shared with the webview, so this module imports nothing.
 */

/** The MIME type of the goals in `inspect_reply`. */
export const goalsMime = "application/vnd.leanpyter.goals+json";

/** Hypotheses of the same type, e.g. `a b : Nat`. */
export interface Hypothesis {
  readonly names: readonly string[];
  readonly type: string;
  /** The value of a `let` hypothesis. */
  readonly value: string | null;
}

/** A goal of a tactic proof. */
export interface Goal {
  /** The case name, if the goal has one. */
  readonly name: string | null;
  readonly hypotheses: readonly Hypothesis[];
  /** The text before the target, e.g. `⊢ `. */
  readonly prefix: string;
  readonly target: string;
}

/** What the goal view shows: goals at the cursor, or why there are none. */
export type GoalViewState =
  | { readonly kind: "goals"; readonly goals: readonly Goal[] }
  | { readonly kind: "message"; readonly text: string };
