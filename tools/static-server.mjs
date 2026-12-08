#!/usr/bin/env node
/**
 * Minimal static file server used by the Playwright `webServer` in
 * playwright.config.mjs.
 *
 * This exists so that running the test suite does not fetch and execute a
 * package from the npm registry at run time. It is built only from Node
 * built-in modules, so everything it runs is pinned by the Node version
 * (package.json `volta.node` locally, `actions/setup-node` in CI) and nothing
 * is resolved outside package-lock.json.
 *
 * Usage: node tools/static-server.mjs [root] [port]
 */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? "_site");
const port = Number.parseInt(process.argv[3] ?? process.env.PORT ?? "8080", 10);
// Loopback only: this serves an unpublished local build, so it should never be
// reachable from the LAN or from other tenants on a CI runner.
const host = process.argv[4] ?? process.env.HOST ?? "127.0.0.1";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".zip": "application/zip",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const contentType = (filePath) =>
  MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";

/**
 * Map a request URL pathname onto a path inside `root`.
 * Returns null when the request is malformed or tries to escape `root`,
 * otherwise { fsPath, urlPath } where urlPath is the normalized, re-encoded
 * request path. Redirects must be built from urlPath, never from the raw
 * pathname, so that a request like "/..//example.com" cannot turn into a
 * protocol-relative redirect to another host.
 */
function resolveWithinRoot(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null; // malformed percent-encoding
  }
  if (decoded.includes("\0")) return null;

  // Normalising against a leading "/" collapses any ".." segments and cannot
  // climb above the root of the URL path.
  const safeRelative = path.posix.normalize("/" + decoded.replace(/\\/g, "/"));
  const resolved = path.resolve(root, "." + safeRelative);

  // Belt and braces: reject anything that still landed outside root.
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;

  const urlPath = safeRelative.split("/").map(encodeURIComponent).join("/");
  return { fsPath: resolved, urlPath };
}

async function statOrNull(filePath) {
  try {
    return await fsp.stat(filePath);
  } catch {
    return null;
  }
}

function sendError(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = `${status} ${message}\n`;
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(res.req?.method === "HEAD" ? undefined : body);
}

/** Parse a single-range `Range` header. Returns null when absent/unsupported. */
function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;

  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size) return "unsatisfiable";
  return { start, end };
}

function sendFile(req, res, filePath, stats) {
  const headers = {
    "content-type": contentType(filePath),
    "accept-ranges": "bytes",
    "last-modified": stats.mtime.toUTCString(),
    // Tests should always see the build that is on disk right now.
    "cache-control": "no-store",
  };

  const range = parseRange(req.headers.range, stats.size);
  if (range === "unsatisfiable") {
    res.writeHead(416, { ...headers, "content-range": `bytes */${stats.size}` });
    res.end();
    return;
  }

  const { start, end } = range ?? { start: 0, end: Math.max(0, stats.size - 1) };
  const length = stats.size === 0 ? 0 : end - start + 1;

  if (range) headers["content-range"] = `bytes ${start}-${end}/${stats.size}`;
  headers["content-length"] = length;

  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD" || length === 0) {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("allow", "GET, HEAD");
    sendError(res, 405, "Method Not Allowed");
    return;
  }

  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    sendError(res, 400, "Bad Request");
    return;
  }

  const resolved = resolveWithinRoot(url.pathname);
  if (resolved === null) {
    sendError(res, 400, "Bad Request");
    return;
  }
  const { fsPath, urlPath } = resolved;

  try {
    const stats = await statOrNull(fsPath);

    if (stats?.isDirectory()) {
      // Match the usual static-server behaviour: redirect "/dir" to "/dir/" so
      // that relative links inside the page resolve correctly.
      if (!urlPath.endsWith("/")) {
        res.writeHead(301, { location: urlPath + "/" + url.search });
        res.end();
        return;
      }
      const indexPath = path.join(fsPath, "index.html");
      const indexStats = await statOrNull(indexPath);
      if (!indexStats?.isFile()) {
        sendError(res, 404, "Not Found");
        return;
      }
      sendFile(req, res, indexPath, indexStats);
      return;
    }

    if (!stats?.isFile()) {
      sendError(res, 404, "Not Found");
      return;
    }

    sendFile(req, res, fsPath, stats);
  } catch {
    sendError(res, 500, "Internal Server Error");
  }
});

server.on("clientError", (_err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

server.on("error", (err) => {
  console.error(`static-server: ${err.message}`);
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`Serving ${root} on http://${host}:${port}`);
});
