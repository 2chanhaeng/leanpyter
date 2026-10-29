/** Small helpers for promises. */

/** Resolves after `ms` milliseconds. */
export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects with a timeout error if `promise` does not settle within `ms` milliseconds. */
export const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), Math.max(ms, 0));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/** Whether `promise` resolves within `ms` milliseconds. */
export const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  withTimeout(promise, ms).then(
    () => true,
    () => false,
  );

/** Marks a promise as handled, so a rejection nobody awaits is not reported. */
export const handled = <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => undefined);
  return promise;
};

/** A promise with its resolve and reject functions. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
}

/** Creates a deferred promise whose rejection is not reported unless awaited. */
export const deferred = <T>(): Deferred<T> => {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise: handled(promise), resolve, reject };
};

/**
 * Wraps an asynchronous function so calls run one after another, each
 * starting when the previous one settled.
 */
export const serialized = <A extends readonly unknown[], R>(
  f: (...args: A) => Promise<R>,
): ((...args: A) => Promise<R>) => {
  let last: Promise<unknown> = Promise.resolve();
  return (...args) => {
    const next = last.then(
      () => f(...args),
      () => f(...args),
    );
    last = handled(next);
    return next;
  };
};
