/**
 * Connection files.  A kernel is started with the path of a JSON file naming
 * the transport, address, ports, and signing key.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/** The channels of a kernel, each with its own port. */
export const channels = ["shell", "iopub", "stdin", "control", "hb"] as const;

/** A kernel channel. */
export type Channel = (typeof channels)[number];

/** The contents of a connection file. */
export interface ConnectionInfo {
  readonly transport: "tcp";
  readonly ip: string;
  readonly shell_port: number;
  readonly iopub_port: number;
  readonly stdin_port: number;
  readonly control_port: number;
  readonly hb_port: number;
  readonly key: string;
  readonly signature_scheme: "hmac-sha256";
  readonly kernel_name: string;
}

/** Starts listening on a free port of `ip`. */
const listen = (ip: string): Promise<net.Server> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, ip, () => resolve(server));
  });

/** Stops a server. */
const close = (server: net.Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()));

/**
 * Finds `count` distinct free ports.  All of them are held open until every
 * port is known, so none is handed out twice; another process may still take
 * one before the kernel binds it, as with other Jupyter clients.
 */
export const freePorts = async (ip: string, count: number): Promise<readonly number[]> => {
  const servers = await Promise.all(Array.from({ length: count }, () => listen(ip)));
  const ports = servers.map((server) => (server.address() as net.AddressInfo).port);
  await Promise.all(servers.map(close));
  return ports;
};

/** Connection information on free local ports with a fresh random key. */
export const newConnection = async (
  kernelName: string,
  ip: string = "127.0.0.1",
): Promise<ConnectionInfo> => {
  const [shell, iopub, stdin, control, hb] = await freePorts(ip, channels.length);
  return {
    transport: "tcp",
    ip,
    shell_port: shell!,
    iopub_port: iopub!,
    stdin_port: stdin!,
    control_port: control!,
    hb_port: hb!,
    key: randomUUID(),
    signature_scheme: "hmac-sha256",
    kernel_name: kernelName,
  };
};

/** The ZeroMQ endpoint of a channel, e.g. `tcp://127.0.0.1:5555`. */
export const endpoint = (info: ConnectionInfo, channel: Channel): string =>
  `${info.transport}://${info.ip}:${info[`${channel}_port`]}`;

/**
 * Writes a connection file into the OS temporary directory, readable only by
 * the user since it holds the key, and returns its path.
 */
export const writeConnectionFile = async (info: ConnectionInfo): Promise<string> => {
  const file = path.join(os.tmpdir(), `leanpyter-${randomUUID()}.json`);
  await fs.writeFile(file, JSON.stringify(info), { mode: 0o600 });
  return file;
};
