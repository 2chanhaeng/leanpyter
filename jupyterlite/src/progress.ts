/** Progress of downloads, as numbers and as the text shown in a cell. */

/** Bytes in a MiB. */
const MIB = 1024 * 1024;

/** Downloaded bytes of a total. */
export interface Amount {
  readonly doneBytes: number;
  readonly totalBytes: number;
}

/** Bytes as MiB with one decimal. */
export const formatMiB = (bytes: number): string => `${(bytes / MIB).toFixed(1)} MiB`;

/** The sum of amounts. */
export const sumAmounts = (amounts: readonly Amount[]): Amount =>
  amounts.reduce(
    (sum, a) => ({
      doneBytes: sum.doneBytes + a.doneBytes,
      totalBytes: sum.totalBytes + a.totalBytes,
    }),
    {
      doneBytes: 0,
      totalBytes: 0,
    },
  );

/** A list of names for a sentence: `A`, `A and B`, `A, B, and C`. */
export const listNames = (names: readonly string[]): string =>
  names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;

/** The text shown while `what` loads. */
export const progressText = (what: string, amount: Amount): string => {
  const percent =
    amount.totalBytes === 0 ? 100 : Math.floor((100 * amount.doneBytes) / amount.totalBytes);
  return `leanpyter: loading ${what}: ${formatMiB(amount.doneBytes)} of ${formatMiB(amount.totalBytes)} (${percent}%)`;
};

/** The text left once `what` has loaded. */
export const loadedText = (what: string, amount: Amount, seconds: number): string =>
  `leanpyter: loaded ${what} (${formatMiB(amount.totalBytes)}) in ${seconds.toFixed(1)} s`;

/**
 * Wraps `fn` so that it runs at most once per `intervalMs`, except for calls
 * marked final, which always run.
 */
export const throttle = <A extends readonly unknown[]>(
  intervalMs: number,
  now: () => number,
  fn: (...args: A) => void,
): ((final: boolean, ...args: A) => void) => {
  let last = Number.NEGATIVE_INFINITY;
  return (final, ...args) => {
    const t = now();
    if (!final && t - last < intervalMs) return;
    last = t;
    fn(...args);
  };
};
