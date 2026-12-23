/**
 * The header of `.olean` files, which names the Lean build that wrote them:
 *
 * | bytes  | field                                  |
 * | ------ | -------------------------------------- |
 * | 0-4    | `olean`                                |
 * | 5      | format version                         |
 * | 6      | flags                                  |
 * | 7-39   | Lean version, padded with NUL          |
 * | 40-79  | githash                                |
 *
 * (`olean_header` in Lean's `src/runtime/object.h`.)  The base address that
 * follows has the size of a pointer and is not read.
 */

/** The marker at the start of every `.olean` file. */
const MARKER = "olean";

/** Where the fields end. */
const HEADER_BYTES = 80;

/** What an `.olean` header says. */
export interface OleanHeader {
  readonly formatVersion: number;
  readonly flags: number;
  readonly leanVersion: string;
  readonly githash: string;
}

/** Text of a NUL-padded field. */
const field = (bytes: Uint8Array, start: number, end: number): string => {
  const raw = bytes.subarray(start, end);
  const nul = raw.indexOf(0);
  return new TextDecoder().decode(nul < 0 ? raw : raw.subarray(0, nul));
};

/** Reads the header of an `.olean` file's first bytes. */
export const parseOleanHeader = (bytes: Uint8Array, path: string): OleanHeader => {
  if (bytes.length < HEADER_BYTES || field(bytes, 0, MARKER.length) !== MARKER) {
    throw new Error(`${path} is not an .olean file (no '${MARKER}' header)`);
  }
  return {
    formatVersion: bytes[5]!,
    flags: bytes[6]!,
    leanVersion: field(bytes, 7, 40),
    githash: field(bytes, 40, 80),
  };
};

/** A header with the given fields, for tests and tools. */
export const oleanHeader = (header: OleanHeader): Uint8Array => {
  const bytes = new Uint8Array(HEADER_BYTES + 8);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode(MARKER), 0);
  bytes[5] = header.formatVersion;
  bytes[6] = header.flags;
  bytes.set(encoder.encode(header.leanVersion).subarray(0, 33), 7);
  bytes.set(encoder.encode(header.githash).subarray(0, 40), 40);
  return bytes;
};
