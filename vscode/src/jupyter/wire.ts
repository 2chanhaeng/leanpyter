/**
 * Jupyter wire messages, mirroring the kernel's `Leanpyter/Protocol/Message.lean`.
 *
 * A message travels as ZeroMQ frames: zero or more routing identities, the
 * delimiter `<IDS|MSG>`, the HMAC-SHA256 hex signature, the header, parent
 * header, metadata, and content as JSON, and zero or more binary buffers.  The
 * signature covers the four JSON frames in order; an empty key disables
 * signing.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/** Protocol version announced in headers, as the kernel does. */
export const protocolVersion = "5.3";

/** The frame separating routing identities from the message. */
export const delimiter = Buffer.from("<IDS|MSG>");

/** A decoded JSON object. */
export type JsonObject = Readonly<Record<string, unknown>>;

/** A message header. */
export type Header = {
  readonly msg_id: string;
  readonly session: string;
  readonly username: string;
  readonly date: string;
  readonly msg_type: string;
  readonly version: string;
};

/** A Jupyter message. */
export interface Message {
  /** Routing identities that precede the delimiter. */
  readonly identities: readonly Buffer[];
  readonly header: Header;
  /** The header of the message this one answers, or `{}`. */
  readonly parentHeader: JsonObject;
  readonly metadata: JsonObject;
  readonly content: JsonObject;
  readonly buffers: readonly Buffer[];
}

/** The client's side of a session. */
export interface Session {
  /** Session identifier sent in every header. */
  readonly id: string;
  /** The HMAC key from the connection file. */
  readonly key: Buffer;
  readonly username: string;
}

/** Creates a session with a fresh random identifier. */
export const newSession = (key: string, username: string = "vscode"): Session => ({
  id: randomUUID(),
  key: Buffer.from(key, "utf8"),
  username,
});

/** Builds a header for a new message of the given type. */
export const newHeader = (session: Session, msgType: string): Header => ({
  msg_id: randomUUID(),
  session: session.id,
  username: session.username,
  date: new Date().toISOString(),
  msg_type: msgType,
  version: protocolVersion,
});

/** Builds a new message of the given type. */
export const newMessage = (
  session: Session,
  msgType: string,
  content: JsonObject = {},
  metadata: JsonObject = {},
): Message => ({
  identities: [],
  header: newHeader(session, msgType),
  parentHeader: {},
  metadata,
  content,
  buffers: [],
});

/** Signs the JSON frames; the signature is empty when the key is empty. */
export const sign = (key: Buffer, jsonFrames: readonly Buffer[]): string =>
  key.length === 0
    ? ""
    : jsonFrames
        .reduce((hmac, frame) => hmac.update(frame), createHmac("sha256", key))
        .digest("hex");

/** The four JSON frames covered by the signature. */
const jsonFrames = (m: Message): readonly Buffer[] =>
  [m.header, m.parentHeader, m.metadata, m.content].map((v) => Buffer.from(JSON.stringify(v)));

/** Serializes a message into signed wire frames. */
export const encode = (key: Buffer, m: Message): Buffer[] => {
  const json = jsonFrames(m);
  return [...m.identities, delimiter, Buffer.from(sign(key, json)), ...json, ...m.buffers];
};

/** Compares signatures in constant time. */
const sameSignature = (a: Buffer, b: Buffer): boolean =>
  a.length === b.length && timingSafeEqual(a, b);

/** Decodes a JSON frame that must hold an object, naming the frame in errors. */
const parseObject = (name: string, frame: Buffer): JsonObject => {
  const value: unknown = JSON.parse(frame.toString("utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name}: not a JSON object`);
  }
  return value as JsonObject;
};

/** Reads a header, requiring its message id and type. */
const toHeader = (json: JsonObject): Header => {
  const str = (name: string, fallback?: string): string => {
    const value = json[name] ?? fallback;
    if (typeof value !== "string") throw new Error(`header: field '${name}' is not a string`);
    return value;
  };
  return {
    msg_id: str("msg_id"),
    session: str("session", ""),
    username: str("username", ""),
    date: str("date", ""),
    msg_type: str("msg_type"),
    version: str("version", protocolVersion),
  };
};

/** Names of the JSON frames, for error messages. */
const frameNames = ["header", "parent_header", "metadata", "content"] as const;

/** Parses and verifies wire frames received from a kernel. */
export const decode = (key: Buffer, frames: readonly Buffer[]): Message => {
  const i = frames.findIndex((frame) => frame.equals(delimiter));
  if (i < 0) throw new Error("missing <IDS|MSG> delimiter");
  if (frames.length < i + 6) {
    throw new Error(`expected at least 5 frames after the delimiter, got ${frames.length - i - 1}`);
  }
  const json = frames.slice(i + 2, i + 6);
  const signature = frames[i + 1]!;
  if (key.length > 0 && !sameSignature(signature, Buffer.from(sign(key, json)))) {
    throw new Error("invalid signature");
  }
  const [header, parentHeader, metadata, content] = json.map((frame, j) =>
    parseObject(frameNames[j]!, frame),
  ) as [JsonObject, JsonObject, JsonObject, JsonObject];
  return {
    identities: frames.slice(0, i),
    header: toHeader(header),
    parentHeader,
    metadata,
    content,
    buffers: frames.slice(i + 6),
  };
};

/** The `msg_id` of a message's parent, if it has one. */
export const parentId = (m: Message): string | undefined => {
  const id = m.parentHeader["msg_id"];
  return typeof id === "string" ? id : undefined;
};
