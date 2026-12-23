/**
 * Downloads stored files: each part from the cache or the network, checked
 * against its SHA-256 before it is used or cached, then decoded.
 *
 * The cache is optional in every way: a browser may refuse the Cache API (as
 * Firefox does in private windows) or run out of quota, and then parts are
 * only downloaded.
 */
import { messageOf } from "../json.ts";
import type { StoredFile, Part } from "./format.ts";
import { sha256 } from "./sha256.ts";

/** The query parameter that makes a cache key name a part's content. */
const CACHE_KEY_PARAMETER = "leanpyter-sha256";

/** Added to fetch errors for files on another origin than the page. */
const CROSS_ORIGIN_HINT =
  " The file is on another origin than this site, so that origin must allow it with CORS " +
  "(Access-Control-Allow-Origin), which a cross-origin isolated page requires for every " +
  "cross-origin fetch. GitHub release downloads send no CORS headers and cannot be used.";

/** Explains a browser without gzip decompression. */
const NO_GZIP =
  "this browser cannot decompress gzip streams (DecompressionStream); " +
  "use Firefox 113, Chrome 80, Safari 16.4, or later";

/** Bytes kept by content: the Cache API, or nothing. */
export interface Store {
  readonly get: (key: string) => Promise<Uint8Array<ArrayBuffer> | undefined>;
  readonly put: (key: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

/** Writes a line to the console of the worker or the test. */
export type Log = (level: "info" | "warn", text: string) => void;

/** A store that keeps nothing. */
export const noStore = (): Store => ({
  get: async () => undefined,
  put: async () => undefined,
  remove: async () => undefined,
});

/**
 * A store on a cache, whose failures are logged once and otherwise ignored:
 * reads miss and writes are dropped, e.g. on `QuotaExceededError`.
 */
export const cacheStore = (cache: Cache, log: Log): Store => {
  let warned = false;
  const warn = (error: unknown): undefined => {
    if (!warned)
      log(
        "warn",
        `leanpyter: the download cache failed, so files are only downloaded: ${messageOf(error)}`,
      );
    warned = true;
    return undefined;
  };
  return {
    get: async (key) => {
      try {
        const response = await cache.match(key);
        return response ? new Uint8Array(await response.arrayBuffer()) : undefined;
      } catch (error) {
        return warn(error);
      }
    },
    put: async (key, bytes) => {
      try {
        await cache.put(key, new Response(bytes));
      } catch (error) {
        warn(error);
      }
    },
    remove: async (key) => {
      try {
        await cache.delete(key);
      } catch (error) {
        warn(error);
      }
    },
  };
};

/** Opens a named cache as a store, or a store that keeps nothing when caches are unavailable. */
export const openCacheStore = async (
  caches: CacheStorage | undefined,
  name: string,
  log: Log,
): Promise<Store> => {
  try {
    if (caches === undefined) throw new Error("the Cache API is not available");
    return cacheStore(await caches.open(name), log);
  } catch (error) {
    log("info", `leanpyter: files are downloaded without caching: ${messageOf(error)}`);
    return noStore();
  }
};

/** What downloading needs. */
export interface Fetcher {
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly store: Store;
  /** The origin of the page, to explain failed fetches from other origins. */
  readonly pageOrigin: string | undefined;
}

/** Reports downloaded bytes of the total stored bytes. */
export type OnProgress = (doneBytes: number, totalBytes: number) => void;

/** The cache key of a part with this content. */
export const partKey = (url: URL, sha: string): string => {
  const key = new URL(url);
  key.searchParams.set(CACHE_KEY_PARAMETER, sha);
  return key.href;
};

/** An error for a failed fetch, with a hint when the URL is on another origin. */
export const fetchError = (url: URL, pageOrigin: string | undefined, cause: string): Error =>
  new Error(
    `could not fetch ${url.href}: ${cause}.` +
      (pageOrigin !== undefined && url.origin !== pageOrigin ? CROSS_ORIGIN_HINT : ""),
  );

/** Reads a response body, reporting the bytes received so far. */
const readBody = async (
  response: Response,
  onBytes: (received: number) => void,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (response.body === null) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onBytes(received);
  }
  const bytes = new Uint8Array(received);
  chunks.reduce((offset, chunk) => (bytes.set(chunk, offset), offset + chunk.length), 0);
  return bytes;
};

/** Fetches a URL's bytes, explaining network, CORS, and HTTP failures. */
export const fetchBytes = async (
  fetcher: Fetcher,
  url: URL,
  cache: RequestCache = "default",
  onBytes: (received: number) => void = () => undefined,
): Promise<Uint8Array<ArrayBuffer>> => {
  const failed = (cause: string): Error => fetchError(url, fetcher.pageOrigin, cause);
  const response = await fetcher.fetch(url.href, { cache }).catch((error: unknown) => {
    throw failed(messageOf(error));
  });
  if (!response.ok) throw failed(`HTTP ${response.status} ${response.statusText}`.trim());
  return readBody(response, onBytes).catch((error: unknown) => {
    throw failed(messageOf(error));
  });
};

/** Checks bytes against a size and SHA-256, naming `what` when they differ. */
export const checkIntegrity = async (
  bytes: Uint8Array<ArrayBuffer>,
  size: number,
  sha: string,
  what: string,
): Promise<void> => {
  if (bytes.length !== size) {
    throw new Error(
      `integrity check failed for ${what}: expected ${size} bytes, got ${bytes.length}`,
    );
  }
  const actual = await sha256(bytes);
  if (actual !== sha) {
    throw new Error(`integrity check failed for ${what}: expected SHA-256 ${sha}, got ${actual}`);
  }
};

/** Whether bytes have a size and SHA-256. */
const matches = async (bytes: Uint8Array<ArrayBuffer>, part: Part): Promise<boolean> =>
  checkIntegrity(bytes, part.size, part.sha256, part.path).then(
    () => true,
    () => false,
  );

/**
 * A part's stored bytes: from the store when it holds them intact, else from
 * the network, checked, then stored.
 */
export const fetchPart = async (
  fetcher: Fetcher,
  base: URL,
  part: Part,
  onBytes: (received: number) => void = () => undefined,
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly cached: boolean }> => {
  const url = new URL(part.path, base);
  const key = partKey(url, part.sha256);
  const cached = await fetcher.store.get(key);
  if (cached !== undefined) {
    if (await matches(cached, part)) return { bytes: cached, cached: true };
    await fetcher.store.remove(key);
  }
  const bytes = await fetchBytes(fetcher, url, "no-store", onBytes);
  await checkIntegrity(bytes, part.size, part.sha256, url.href);
  await fetcher.store.put(key, bytes);
  return { bytes, cached: false };
};

/** Whether this environment decompresses gzip streams. */
export const canGunzip = (): boolean => {
  try {
    return (
      typeof DecompressionStream === "function" && new DecompressionStream("gzip") !== undefined
    );
  } catch {
    return false;
  }
};

/** A stream of the values an async iterator yields. */
const streamOf = (
  source: AsyncIterator<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> =>
  new ReadableStream({
    pull: async (controller) => {
      const { value, done } = await source.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: async (reason) => {
      await source.return?.(reason);
    },
  });

/** Reads a stream into a buffer of exactly `size` bytes. */
const readExactly = async (
  stream: ReadableStream<Uint8Array>,
  size: number,
  what: string,
): Promise<Uint8Array<ArrayBuffer>> => {
  const output = new Uint8Array(size);
  const reader = stream.getReader();
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.length > size) {
      await reader.cancel();
      throw new Error(`${what} decodes to more than its ${size} bytes`);
    }
    output.set(value, offset);
    offset += value.length;
  }
  if (offset !== size) throw new Error(`${what} decodes to ${offset} bytes instead of ${size}`);
  return output;
};

/**
 * Loads a stored file: its parts in order from `base`, decoded.  Progress
 * counts stored bytes, whether downloaded or read from the store.
 */
export const loadStored = async (
  fetcher: Fetcher,
  base: URL,
  file: StoredFile,
  what: string,
  onProgress: OnProgress = () => undefined,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (file.encoding === "gzip" && !canGunzip()) throw new Error(`cannot load ${what}: ${NO_GZIP}`);
  const total = file.parts.reduce((sum, p) => sum + p.size, 0);
  async function* parts(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    let done = 0;
    onProgress(done, total);
    for (const part of file.parts) {
      const { bytes } = await fetchPart(fetcher, base, part, (received) =>
        onProgress(done + Math.min(received, part.size), total),
      );
      done += part.size;
      onProgress(done, total);
      yield bytes;
    }
  }
  const stored = streamOf(parts());
  const decoded =
    file.encoding === "gzip"
      ? stored.pipeThrough(
          new DecompressionStream("gzip") as ReadableWritablePair<
            Uint8Array,
            Uint8Array<ArrayBuffer>
          >,
        )
      : stored;
  return readExactly(decoded, file.size, what);
};
