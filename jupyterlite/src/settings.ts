/**
 * The kernel's settings, from `litePluginSettings` in `jupyter-lite.json`
 * under the plugin's id.  Every setting has a default, so a site that copies
 * the project's bundle to `leanpyter/` needs none.
 */
import {
  isObject,
  optional,
  readBoolean,
  readCount,
  readString,
  readStrings,
  type JsonObject,
} from "./json.ts";
import type { InitSettings } from "./protocol.ts";

/** The plugin id, which is also the key in `litePluginSettings`. */
export const PLUGIN_ID = "@leanpyter/jupyterlite-kernel:kernel";

/** Where the site serves the bundle, relative to the site's base URL. */
export const DEFAULT_BUNDLE_URL = "leanpyter/";

/** Where the `.olean` files go in the virtual file system, as `web/README.md` defaults. */
export const DEFAULT_SEARCH_PATH = "/lib/lean";

/** Packs loaded as soon as Lean boots: every cell imports `Init`. */
export const DEFAULT_PRELOAD = ["Init"] as const;

/** Settings passed through to `leanpyter_web_call_init` when given. */
const INIT_COUNTS = [
  "snapshotLimit",
  "memoryLimitBytes",
  "importReserveBytes",
  "memoryWarnBytes",
] as const;

/** The resolved settings. */
export interface Settings {
  /** Absolute URL of the bundle directory, ending in `/`. */
  readonly bundleUrl: string;
  readonly preload: readonly string[];
  readonly useCache: boolean;
  readonly init: InitSettings;
}

/** What the plugin settings say, before defaults: invalid values throw. */
export const readSettings = (raw: unknown, siteUrl: string): Settings => {
  const what = `litePluginSettings["${PLUGIN_ID}"]`;
  if (raw !== undefined && !isObject(raw)) throw new Error(`${what} must be an object`);
  const o: JsonObject = raw ?? {};
  const bundle = optional(o, "bundleUrl", what, readString) ?? DEFAULT_BUNDLE_URL;
  const counts = Object.fromEntries(
    INIT_COUNTS.flatMap((key) => {
      const value = optional(o, key, what, readCount);
      return value === undefined ? [] : [[key, value]];
    }),
  );
  return {
    bundleUrl: directoryUrl(bundle, siteUrl),
    preload: optional(o, "preload", what, readStrings) ?? DEFAULT_PRELOAD,
    useCache: optional(o, "cache", what, readBoolean) ?? true,
    init: {
      searchPath: optional(o, "searchPath", what, readString) ?? DEFAULT_SEARCH_PATH,
      ...counts,
    },
  };
};

/** An absolute directory URL: `url` resolved against `base`, ending in `/`. */
export const directoryUrl = (url: string, base: string): string => {
  const resolved = new URL(url, base);
  if (!resolved.pathname.endsWith("/")) resolved.pathname += "/";
  return resolved.href;
};

/** The kernel's entry in the `litePluginSettings` page option, which holds JSON text. */
export const pluginSettings = (litePluginSettings: string): unknown => {
  const all: unknown = JSON.parse(litePluginSettings === "" ? "{}" : litePluginSettings);
  return isObject(all) ? all[PLUGIN_ID] : undefined;
};

/**
 * Why a bundle URL cannot work, or `undefined`.  Lean's threads are workers
 * started from the bundle's script, and browsers only start workers from the
 * page's own origin.
 */
export const bundleUrlProblem = (bundleUrl: string, pageOrigin: string): string | undefined =>
  new URL(bundleUrl).origin === pageOrigin
    ? undefined
    : `leanpyter cannot start: the bundle URL ${bundleUrl} is not on this site's origin (${pageOrigin}). ` +
      "Lean's threads run in workers started from the bundle's script, and browsers only start " +
      "workers from the page's own origin, so serve the bundle from this site and set bundleUrl to " +
      "its path. A GitHub release URL cannot work in any case, as it sends no CORS headers.";
