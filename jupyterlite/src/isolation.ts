/** Cross-origin isolation, which Lean's threads need for `SharedArrayBuffer`. */

/** What the site owner must configure when the page is not isolated. */
export const ISOLATION_REQUIRED =
  "leanpyter cannot start: this page is not cross-origin isolated, and Lean's WebAssembly " +
  "runtime needs SharedArrayBuffer for its threads. The site must serve every file (pages, " +
  "scripts, workers, and the kernel bundle) with the headers\n" +
  "  Cross-Origin-Opener-Policy: same-origin\n" +
  "  Cross-Origin-Embedder-Policy: require-corp\n" +
  "and files from other origins must then be served with CORS headers. If the notebook is " +
  'embedded in an iframe, the iframe needs allow="cross-origin-isolated" and the page ' +
  "around it must be isolated too.";

/** The globals that tell whether a context is isolated. */
export interface IsolationGlobals {
  readonly crossOriginIsolated?: boolean;
  readonly SharedArrayBuffer?: unknown;
}

/** Why a context cannot run the kernel, or `undefined` when it can. */
export const isolationProblem = (scope: IsolationGlobals): string | undefined =>
  scope.crossOriginIsolated === true && typeof scope.SharedArrayBuffer === "function"
    ? undefined
    : ISOLATION_REQUIRED;
