import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { suite, test } from "node:test";
import type { Part } from "../src/bundle/format.ts";
import {
  cacheStore,
  fetchPart,
  openCacheStore,
  partKey,
  type Fetcher,
  type Store,
} from "../src/bundle/fetcher.ts";

/** The content of the part served in these tests. */
const servedBytes = new TextEncoder().encode("olean bytes");

/** The part as an index lists it. */
const listedPart: Part = Object.freeze({
  path: "Init-000.bin",
  size: servedBytes.length,
  sha256: createHash("sha256").update(servedBytes).digest("hex"),
});

/** The base URL of the packs. */
const BASE = new URL("https://site.test/leanpyter/packs/");

/** A fetcher serving `servedBytes` for every URL and counting requests. */
const countingFetcher = (
  store: Store,
  body: Uint8Array = servedBytes,
): Fetcher & { readonly count: () => number } => {
  let count = 0;
  return {
    fetch: async () => {
      count++;
      return new Response(body.slice());
    },
    store,
    pageOrigin: "https://site.test",
    count: () => count,
  };
};

/** A store in a map. */
const mapStore = (): Store & { readonly map: Map<string, Uint8Array<ArrayBuffer>> } => {
  const map = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    map,
    get: async (key) => map.get(key),
    put: async (key, bytes) => void map.set(key, bytes),
    remove: async (key) => void map.delete(key),
  };
};

/** A Cache whose every operation throws, as in a private window or over quota. */
const brokenCache = (name: string): Cache =>
  ({
    match: async () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
    put: async () => {
      throw new DOMException("quota", name);
    },
    delete: async () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  }) as unknown as Cache;

suite("download cache", () => {
  test("a part is fetched once, then read from the store", async () => {
    const store = mapStore();
    const fetcher = countingFetcher(store);
    const first = await fetchPart(fetcher, BASE, listedPart);
    assert.equal(first.cached, false);
    assert.equal(store.map.has(partKey(new URL(listedPart.path, BASE), listedPart.sha256)), true);
    const second = await fetchPart(fetcher, BASE, listedPart);
    assert.equal(second.cached, true);
    assert.deepEqual(second.bytes, servedBytes);
    assert.equal(fetcher.count(), 1);
  });

  test("a corrupt cached part is replaced from the network", async () => {
    const store = mapStore();
    store.map.set(
      partKey(new URL(listedPart.path, BASE), listedPart.sha256),
      new TextEncoder().encode("olean bytez"),
    );
    const fetcher = countingFetcher(store);
    const part = await fetchPart(fetcher, BASE, listedPart);
    assert.equal(part.cached, false);
    assert.deepEqual(
      store.map.get(partKey(new URL(listedPart.path, BASE), listedPart.sha256)),
      servedBytes,
    );
  });

  test("a failing cache only means downloading, and is reported once", async () => {
    const logged: string[] = [];
    const store = cacheStore(brokenCache("QuotaExceededError"), (_, text) => logged.push(text));
    const fetcher = countingFetcher(store);
    assert.deepEqual((await fetchPart(fetcher, BASE, listedPart)).bytes, servedBytes);
    assert.deepEqual((await fetchPart(fetcher, BASE, listedPart)).bytes, servedBytes);
    assert.equal(fetcher.count(), 2);
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /only downloaded/);
  });

  test("without the Cache API, or when opening it throws, nothing is cached", async () => {
    const logged: string[] = [];
    const none = await openCacheStore(undefined, "c", (_, text) => logged.push(text));
    assert.equal(await none.get("k"), undefined);
    const refusing = {
      open: async () => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    } as unknown as CacheStorage;
    const refused = await openCacheStore(refusing, "c", (_, text) => logged.push(text));
    await refused.put("k", servedBytes);
    assert.equal(await refused.get("k"), undefined);
    assert.equal(logged.length, 2);
  });

  test("content that does not match the index is refused, not cached", async () => {
    const store = mapStore();
    const fetcher = countingFetcher(store, new TextEncoder().encode("tampered!!!"));
    await assert.rejects(
      fetchPart(fetcher, BASE, listedPart),
      /integrity check failed for https:\/\/site\.test\/leanpyter\/packs\/Init-000\.bin/,
    );
    assert.equal(store.map.size, 0);
  });

  test("failed fetches from another origin explain CORS", async () => {
    const fetcher: Fetcher = {
      fetch: async () => {
        throw new TypeError("NetworkError when attempting to fetch resource.");
      },
      store: mapStore(),
      pageOrigin: "https://site.test",
    };
    await assert.rejects(
      fetchPart(fetcher, new URL("https://github.com/o/r/releases/download/v1/"), listedPart),
      /could not fetch https:\/\/github\.com.*NetworkError.*CORS.*GitHub release downloads send no CORS headers/s,
    );
    await assert.rejects(
      fetchPart(fetcher, BASE, listedPart),
      (error: Error) => !/CORS/.test(error.message),
    );
  });
});
