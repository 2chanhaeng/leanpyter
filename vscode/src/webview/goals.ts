/** The script of the Lean Goals view; it renders the states the extension posts. */
import type { Goal, GoalViewState, Hypothesis } from "../jupyter/goals.ts";

declare const acquireVsCodeApi: () => { postMessage: (message: unknown) => void };

/** An element with a class and text. */
const element = (tag: string, className: string, text: string): HTMLElement => {
  const e = document.createElement(tag);
  e.className = className;
  e.textContent = text;
  return e;
};

/** A hypothesis line, e.g. `a b : Nat` or `x : Nat := 1`; anonymous names are left out. */
const hypothesis = ({ names, type, value }: Hypothesis): HTMLElement => {
  const named = names.filter((n) => n !== "[anonymous]").join(" ");
  const definition = value === null ? "" : ` := ${value}`;
  return element("div", "hypothesis", `${named === "" ? "" : `${named} `}: ${type}${definition}`);
};

/** A goal: its case, hypotheses, and target. */
const goal = (g: Goal): HTMLElement => {
  const section = element("section", "goal", "");
  if (g.name !== null) section.append(element("div", "case", `case ${g.name}`));
  section.append(...g.hypotheses.map(hypothesis), element("div", "target", g.prefix + g.target));
  return section;
};

/** The elements showing a state. */
const render = (state: GoalViewState): readonly HTMLElement[] =>
  state.kind === "message"
    ? [element("p", "message", state.text)]
    : state.goals.length === 0
      ? [element("p", "message", "No goals")]
      : [
          element(
            "p",
            "message",
            state.goals.length === 1 ? "1 goal" : `${state.goals.length} goals`,
          ),
          ...state.goals.map(goal),
        ];

const root = document.getElementById("goals");
window.addEventListener("message", (event: MessageEvent<GoalViewState>) =>
  root?.replaceChildren(...render(event.data)),
);
acquireVsCodeApi().postMessage({ kind: "ready" });
