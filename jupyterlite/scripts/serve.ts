/**
 * Serves a built JupyterLite site for local development with the headers
 * that make pages cross-origin isolated, which the kernel needs:
 *
 *     node scripts/serve.ts [<dir>] [--port <port>]
 *
 * Listens on 127.0.0.1 only; `localhost` is a secure context, so the Cache
 * API and `crossOriginIsolated` work without HTTPS.
 */
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { parseArgs } from "node:util";

/** Headers on every response. */
const ISOLATION_HEADERS = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-cache",
});

/** Media types by extension; others are served as bytes. */
const MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json"],
  [".ipynb", "application/json"],
  [".webmanifest", "application/manifest+json"],
  [".wasm", "application/wasm"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".map", "application/json"],
]);

/** The default port. */
const DEFAULT_PORT = 8000;

/** The JupyterLab page of a site, the one to open. */
const LAB_PAGE = "lab/index.html";

/** What to answer for a request path: a file, a redirect to a directory, or nothing. */
type Target = { readonly file: string } | { readonly redirect: string } | undefined;

/** Resolves a request path below the root; directories serve their `index.html`. */
const resolveTarget = async (root: string, urlPath: string): Promise<Target> => {
  const file = path.resolve(root, `.${decodeURIComponent(urlPath)}`);
  if (file !== root && !file.startsWith(`${root}${path.sep}`)) return undefined;
  const stat = await fs.stat(file).catch(() => undefined);
  if (stat?.isDirectory()) {
    return urlPath.endsWith("/")
      ? resolveTarget(root, `${urlPath}index.html`)
      : { redirect: `${urlPath}/` };
  }
  return stat?.isFile() ? { file } : undefined;
};

/** Answers one request. */
const serve = async (
  root: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> => {
  const target = await resolveTarget(
    root,
    new URL(request.url ?? "/", "http://localhost").pathname,
  );
  if (target === undefined) {
    response
      .writeHead(404, { ...ISOLATION_HEADERS, "Content-Type": "text/plain" })
      .end("not found\n");
  } else if ("redirect" in target) {
    response.writeHead(301, { ...ISOLATION_HEADERS, Location: target.redirect }).end();
  } else {
    const type = MEDIA_TYPES.get(path.extname(target.file)) ?? "application/octet-stream";
    response.writeHead(200, { ...ISOLATION_HEADERS, "Content-Type": type });
    if (request.method === "HEAD") response.end();
    else createReadStream(target.file).pipe(response);
  }
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: "string", default: String(DEFAULT_PORT) } },
});
const root = path.resolve(positionals[0] ?? "_output");
const port = Number(values.port);

const server = createServer((request, response) => {
  serve(root, request, response).catch((error: unknown) => {
    response.writeHead(500, ISOLATION_HEADERS).end(String(error));
  });
});
server.on("error", (error) => {
  console.error(`serve.ts: ${error.message}`);
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  const base = `http://localhost:${(server.address() as AddressInfo).port}/`;
  console.log(`serving ${root} at ${base} (cross-origin isolated); Ctrl+C stops`);
  console.log(`open ${new URL(LAB_PAGE, base).href}`);
});
