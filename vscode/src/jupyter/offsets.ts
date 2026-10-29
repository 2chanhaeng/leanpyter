/**
 * Offsets in text.  Jupyter counts cursor positions in code points, VS Code
 * in UTF-16 code units; they differ for characters outside the Basic
 * Multilingual Plane, such as `𝔽`.
 */

/** The UTF-16 offset of the `codePoints`-th code point of `text`. */
export const utf16Offset = (text: string, codePoints: number): number =>
  Array.from(text).slice(0, codePoints).join("").length;

/** The number of code points before a UTF-16 offset of `text`. */
export const codePointOffset = (text: string, utf16: number): number =>
  Array.from(text.slice(0, utf16)).length;
