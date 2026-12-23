/**
 * Reading untrusted JSON: each reader checks one field and names it in the
 * error, so a broken manifest or reply says what is wrong with it.
 */

/** A decoded JSON object. */
export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether a value is a JSON object (not an array or null). */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses JSON text that must hold an object. */
export const parseObject = (text: string, what: string): JsonObject => {
  const value: unknown = JSON.parse(text);
  if (!isObject(value)) throw new Error(`${what}: not a JSON object`);
  return value;
};

/** Throws the error of a field that does not hold what it must. */
const invalid = (what: string, key: string, expected: string): never => {
  throw new Error(`${what}: '${key}' must be ${expected}`);
};

/** A string field. */
export const readString = (o: JsonObject, key: string, what: string): string => {
  const value = o[key];
  return typeof value === "string" ? value : invalid(what, key, "a string");
};

/** A field holding a non-negative safe integer, such as a size or offset. */
export const readCount = (o: JsonObject, key: string, what: string): number => {
  const value = o[key];
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : invalid(what, key, "a non-negative integer");
};

/** A boolean field. */
export const readBoolean = (o: JsonObject, key: string, what: string): boolean => {
  const value = o[key];
  return typeof value === "boolean" ? value : invalid(what, key, "true or false");
};

/** An object field. */
export const readObject = (o: JsonObject, key: string, what: string): JsonObject => {
  const value = o[key];
  return isObject(value) ? value : invalid(what, key, "an object");
};

/** An array field. */
export const readArray = (o: JsonObject, key: string, what: string): readonly unknown[] => {
  const value = o[key];
  return Array.isArray(value) ? value : invalid(what, key, "an array");
};

/** An array of strings. */
export const readStrings = (o: JsonObject, key: string, what: string): readonly string[] => {
  const values = readArray(o, key, what);
  return values.every((v) => typeof v === "string")
    ? (values as readonly string[])
    : invalid(what, key, "an array of strings");
};

/** An array of objects. */
export const readObjects = (o: JsonObject, key: string, what: string): readonly JsonObject[] => {
  const values = readArray(o, key, what);
  return values.every(isObject) ? values : invalid(what, key, "an array of objects");
};

/** A field read by `read` when present, else `undefined`. */
export const optional = <T>(
  o: JsonObject,
  key: string,
  what: string,
  read: (o: JsonObject, key: string, what: string) => T,
): T | undefined => (o[key] === undefined ? undefined : read(o, key, what));

/** The message of a thrown value. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
