import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/**
 * Serves the built renderer on an ephemeral loopback port. The API's CORS
 * policy admits only http loopback origins, which rules out file:// and custom
 * schemes.
 */
export const startStaticServer = (root: string): Promise<{ readonly server: Server; readonly origin: string }> => {
  const server = createServer((request, response) => {
    const reply = (status: number, body: string | Buffer, contentType = "text/plain; charset=utf-8") => {
      response.writeHead(status, {
        "content-type": contentType,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      response.end(request.method === "HEAD" ? undefined : body);
    };

    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    if (request.headers.host !== `127.0.0.1:${port}`) return reply(403, "Forbidden");
    if (request.method !== "GET" && request.method !== "HEAD") return reply(405, "Method not allowed");

    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname);
    } catch {
      return reply(400, "Bad request");
    }
    const file = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    const contentType = CONTENT_TYPES[path.extname(file)];
    if (!file.startsWith(root + path.sep) || pathname.includes("\0") || contentType === undefined) {
      return reply(404, "Not found");
    }
    readFile(file).then(
      (body) => reply(200, body, contentType),
      () => reply(404, "Not found"),
    );
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) return reject(new Error("No listening address"));
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    });
  });
};
