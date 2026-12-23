/**
 * Checking a bundle directory with the worker's own loading code, before it
 * is deployed: every part's size and SHA-256, every file's decoded content,
 * and every file of every pack.
 */
import * as fs from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MANIFEST_NAME, parseManifest, parsePackIndex, type Manifest } from "../bundle/format.ts";
import { checkIntegrity, loadStored, noStore, type Fetcher } from "../bundle/fetcher.ts";
import { verifyPackFiles } from "../bundle/packs.ts";
import { parseObject } from "../json.ts";

/** A `fetch` for `file:` URLs, which Node's `fetch` does not read. */
export const fileFetch = async (url: string): Promise<Response> => {
  try {
    return new Response(await fs.readFile(fileURLToPath(url)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return new Response(null, { status: 404, statusText: "Not Found" });
    throw error;
  }
};

/** What a verified bundle holds. */
export interface Verified {
  readonly manifest: Manifest;
  readonly packs: number;
  readonly files: number;
  readonly fileBytes: number;
}

/** Checks a bundle directory; throws on the first problem. */
export const verifyBundle = async (
  dir: string,
  log: (text: string) => void = () => undefined,
): Promise<Verified> => {
  const base = pathToFileURL(`${dir.replace(/\/+$/, "")}/`);
  const fetcher: Fetcher = { fetch: fileFetch, store: noStore(), pageOrigin: undefined };
  const manifest = parseManifest(
    parseObject(await fs.readFile(new URL(MANIFEST_NAME, base), "utf8"), MANIFEST_NAME),
  );
  const files = Object.fromEntries(
    await Promise.all(
      Object.entries(manifest.files).map(async ([name, file]) => {
        const bytes = await loadStored(fetcher, base, file, name);
        await checkIntegrity(bytes, file.size, file.sha256, name);
        log(`ok ${name} (${file.parts.length} parts)`);
        return [name, bytes] as const;
      }),
    ),
  );
  if (manifest.packIndex === undefined) return { manifest, packs: 0, files: 0, fileBytes: 0 };
  const indexUrl = new URL(manifest.packIndex, base);
  const index = parsePackIndex(
    parseObject(new TextDecoder().decode(files[manifest.packIndex]), indexUrl.href),
  );
  if (index.lean.githash !== manifest.lean.githash) {
    throw new Error(
      `the packs are for Lean ${index.lean.githash}, the manifest says ${manifest.lean.githash}`,
    );
  }
  let packedFiles = 0;
  let fileBytes = 0;
  for (const [name, pack] of Object.entries(index.packs)) {
    const content = await loadStored(fetcher, indexUrl, pack, `pack ${name}`);
    await verifyPackFiles(name, pack, content);
    packedFiles += pack.files.length;
    fileBytes += pack.size;
    log(`ok pack ${name} (${pack.files.length} files, ${pack.parts.length} parts)`);
  }
  return {
    manifest,
    packs: Object.keys(index.packs).length,
    files: packedFiles,
    fileBytes,
  };
};
