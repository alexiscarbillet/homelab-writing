// Serves the rendered book (src/book.js) to signed-in household members.
//
// Everyone with a personal certificate (admin or member) can read; a device or probe certificate
// gets 403 (src/identity.js). /healthz answers without identity, for the kubelet. With METRICS_PORT
// set, /metrics is only served there (createMetricsServer): the app port is reachable through the
// ingress.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, posix, resolve, sep } from "node:path";
import { authzMetrics, identityFromRequest, recordDenied } from "./identity.js";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8"
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin"
};

function send(response, status, body, type = "text/html; charset=utf-8") {
  response.count?.(status);
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-store" });
  response.end(body);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function page(title, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;line-height:1.5}code{background:#eee;padding:0 .2em}</style>
</head><body><h1>${escapeHtml(title)}</h1><p>${message}</p></body></html>`;
}

// Maps a URL path to a file inside root, or null if it would leave root.
export function resolveInside(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const base = resolve(root);
  // URL paths are POSIX: normalize as one (".." cannot climb above "/"), then join under root.
  const clean = posix.normalize(`/${decoded}`).replace(/^\/+/, "");
  const target = resolve(base, clean);
  return target === base || target.startsWith(base + sep) ? target : null;
}

async function fileFor(root, pathname) {
  const target = resolveInside(root, pathname);
  if (!target) return null;
  const base = resolve(root);
  const relPath = target === base ? "" : target.slice(base.length + sep.length).split(sep).join("/");
  try {
    const info = await stat(target);
    if (info.isFile()) return { path: target, size: info.size, isDirIndex: false, relPath };
    if (info.isDirectory()) {
      const index = join(target, "index.html");
      const indexInfo = await stat(index);
      if (indexInfo.isFile()) return { path: index, size: indexInfo.size, isDirIndex: true, relPath };
    }
  } catch {
    return null;
  }
  return null;
}

function prometheus(book, requests) {
  const lines = [
    "# HELP homelab_writing_http_requests_total HTTP responses, by status class.",
    "# TYPE homelab_writing_http_requests_total counter"
  ];
  for (const [cls, n] of requests) lines.push(`homelab_writing_http_requests_total{status="${cls}"} ${n}`);
  return `${lines.join("\n")}\n${book.metrics()}${authzMetrics()}`;
}

function sendMetrics(response, body) {
  response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
  response.end(body);
}

export function createApp({ book, env = process.env } = {}) {
  const separateMetrics = Boolean(env.METRICS_PORT);
  const requests = new Map(); // status class -> count
  const count = (status) => {
    const key = `${Math.floor(status / 100)}xx`;
    requests.set(key, (requests.get(key) ?? 0) + 1);
  };

  const server = createServer(async (request, response) => {
    response.count = count;
    try {
      const { pathname, search } = new URL(request.url, "http://localhost");
      if (request.method === "GET" && pathname === "/healthz") {
        return send(response, 200, JSON.stringify({ status: "ok" }), "application/json; charset=utf-8");
      }
      if (request.method === "GET" && pathname === "/metrics") {
        if (separateMetrics) return send(response, 404, page("Not found", "Not found."));
        return sendMetrics(response, prometheus(book, requests));
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return send(response, 405, page("Not allowed", "The book is read-only."));
      }
      const identity = identityFromRequest(request, env);
      if (!identity) {
        recordDenied({ reason: "unauthenticated", action: "book.read", path: pathname });
        return send(response, 403, page("Certificate required", "Open the book with your personal certificate."));
      }

      const root = book.state.current;
      if (!root) {
        const why = book.state.error ? `<br><code>${escapeHtml(book.state.error)}</code>` : "";
        return send(response, 503, page("The book is not ready yet", `The first build has not finished.${why}`));
      }
      const file = await fileFor(root, pathname);
      if (!file) {
        const notFound = await fileFor(root, "/404.html");
        if (notFound) {
          count(404);
          response.writeHead(404, { ...SECURITY_HEADERS, "Content-Type": TYPES[".html"], "Cache-Control": "no-cache" });
          return createReadStream(notFound.path).pipe(response);
        }
        return send(response, 404, page("Not found", 'This page is not here. <a href="/">Back to the library</a>.'));
      }
      // mdBook emits relative asset/chapter links, so a book folder URL needs its trailing slash.
      if (file.isDirIndex && file.relPath && !pathname.endsWith("/")) {
        const location = `/${file.relPath.split("/").map(encodeURIComponent).join("/")}/${search}`;
        count(302);
        response.writeHead(302, { ...SECURITY_HEADERS, Location: location, "Cache-Control": "no-store" });
        return response.end();
      }
      count(200);
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": TYPES[extname(file.path).toLowerCase()] ?? "application/octet-stream",
        "Content-Length": file.size,
        "Cache-Control": "no-cache"
      });
      if (request.method === "HEAD") return response.end();
      createReadStream(file.path).on("error", () => response.destroy()).pipe(response);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "request_failed", message: error.message }));
      if (!response.headersSent) send(response, 500, page("Error", "Something went wrong."));
      else response.destroy();
    }
  });

  server.metrics = () => prometheus(book, requests);
  return server;
}

// /metrics alone, on METRICS_PORT: only vmagent and the host may reach it (homelab-app chart).
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    if (request.method === "GET" && pathname === "/metrics") return sendMetrics(response, app.metrics());
    response.writeHead(404).end();
  });
}
