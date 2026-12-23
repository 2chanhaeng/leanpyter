/**
 * Writing a file as parts: its bytes, gzip-compressed or not, cut into parts
 * of at most `partSize` bytes, each with its SHA-256.  Memory use stays at one
 * part however large the file is.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGzip } from "node:zlib";
import type { BundleFile, Part } from "../bundle/format.ts";

/** Bytes in a MiB. */
const MIB = 1024 * 1024;

/**
 * The default part size: below the 25 MiB per-file limit of Cloudflare Pages
 * and Workers static assets, and GitHub's 50 MiB warning.
 */
export const DEFAULT_PART_SIZE = 20 * MIB;

/** How parts are written. */
export interface StoreOptions {
  /** The directory that part paths are relative to. */
  readonly dir: string;
  /** The path of the `index`th part, relative to `dir`. */
  readonly partPath: (index: number) => string;
  readonly partSize: number;
  readonly gzip: boolean;
}

/** The hex SHA-256 of bytes. */
export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Writes stored bytes as parts. */
const writeParts = async (
  stored: AsyncIterable<Uint8Array>,
  options: StoreOptions,
): Promise<readonly Part[]> => {
  const parts: Part[] = [];
  const buffer = Buffer.alloc(options.partSize);
  let fill = 0;
  const flush = async (): Promise<void> => {
    if (fill === 0) return;
    const bytes = buffer.subarray(0, fill);
    const partPath = options.partPath(parts.length);
    const file = path.join(options.dir, ...partPath.split("/").map(decodeURIComponent));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
    parts.push({ path: partPath, size: fill, sha256: sha256Hex(bytes) });
    fill = 0;
  };
  for await (const chunk of stored) {
    for (let offset = 0; offset < chunk.length;) {
      const n = Math.min(options.partSize - fill, chunk.length - offset);
      buffer.set(chunk.subarray(offset, offset + n), fill);
      fill += n;
      offset += n;
      if (fill === options.partSize) await flush();
    }
  }
  await flush();
  return parts;
};

/** Stores the bytes a source yields as parts; returns the file's manifest entry. */
export const storeFile = async (
  source: AsyncIterable<Uint8Array>,
  options: StoreOptions,
): Promise<BundleFile> => {
  const hash = createHash("sha256");
  let size = 0;
  async function* decoded(): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      hash.update(chunk);
      size += chunk.length;
      yield chunk;
    }
  }
  if (!options.gzip) {
    const parts = await writeParts(decoded(), options);
    return { encoding: "identity", size, sha256: hash.digest("hex"), parts };
  }
  const gzip = createGzip({ level: constants.Z_BEST_COMPRESSION });
  const [, parts] = await Promise.all([
    pipeline(Readable.from(decoded()), gzip),
    writeParts(gzip, options),
  ]);
  return { encoding: "gzip", size, sha256: hash.digest("hex"), parts };
};

/** The chunks of a file on disk. */
export const fileChunks = (file: string): AsyncIterable<Uint8Array> => createReadStream(file);

/** A path segment safe in a URL. */
export const urlSegment = (name: string): string => encodeURIComponent(name);
