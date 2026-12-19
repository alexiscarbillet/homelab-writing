import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer, resolveInside } from "../src/app.js";
import { resetAuthzMetrics } from "../src/identity.js";

// Traefik's passTLSClientCert header (src/identity.js); a device certificate has no OU.
const CERT_HEADER = "X-Forwarded-Tls-Client-Cert-Info";
const personal = (role, name) => encodeURIComponent(`Subject="OU=${role},CN=${name}"`);
const device = (name) => encodeURIComponent(`Subject="CN=${name}"`);
const PROD = { IDENTITY_REQUIRED: "true" };

function fakeBook(current, error = null) {
  return { state: { current, error }, metrics: () => "homelab_writing_book_built 1\n" };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

async function siteDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "writing-site-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "part1"));
  await writeFile(join(dir, "index.html"), "<p>home</p>");
  await writeFile(join(dir, "part1", "index.html"), "<p>part one</p>");
  await writeFile(join(dir, "book.css"), "body{}");
  await writeFile(join(dir, "404.html"), "<p>missing page</p>");
  return dir;
}

test("serves the book to personal certificates only", async (t) => {
  resetAuthzMetrics();
  const server = createApp({ book: fakeBook(await siteDir(t)), env: PROD });
  const base = await listen(server);
  t.after(() => close(server));

  const ok = await fetch(`${base}/`, { headers: { [CERT_HEADER]: personal("member", "bob") } });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "<p>home</p>");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");

  const dirIndex = await fetch(`${base}/part1/`, { headers: { [CERT_HEADER]: personal("admin", "alice") } });
  assert.equal(await dirIndex.text(), "<p>part one</p>");

  const redirect = await fetch(`${base}/part1?q=1`, {
    redirect: "manual",
    headers: { [CERT_HEADER]: personal("member", "bob") }
  });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "/part1/?q=1");

  const css = await fetch(`${base}/book.css`, { headers: { [CERT_HEADER]: personal("member", "bob") } });
  assert.match(css.headers.get("content-type"), /text\/css/);

  const deviceCert = await fetch(`${base}/`, { headers: { [CERT_HEADER]: device("phone") } });
  assert.equal(deviceCert.status, 403);
  const none = await fetch(`${base}/`);
  assert.equal(none.status, 403);

  const missing = await fetch(`${base}/nope.html`, { headers: { [CERT_HEADER]: personal("member", "bob") } });
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), "<p>missing page</p>");

  const post = await fetch(`${base}/`, { method: "POST", headers: { [CERT_HEADER]: personal("admin", "alice") } });
  assert.equal(post.status, 405);
});

test("never serves files outside the build", async (t) => {
  const dir = await siteDir(t);
  assert.equal(resolveInside(dir, "/../../etc/passwd"), join(dir, "etc", "passwd"));
  assert.equal(resolveInside(dir, "/%2e%2e/%2e%2e/secret"), join(dir, "secret"));
  assert.equal(resolveInside(dir, "/a%00b"), null);
  assert.equal(resolveInside(dir, "/%E0%A4%A"), null);

  const server = createApp({ book: fakeBook(dir), env: PROD });
  const base = await listen(server);
  t.after(() => close(server));
  const escaped = await fetch(`${base}/..%2f..%2fpackage.json`, { headers: { [CERT_HEADER]: personal("member", "bob") } });
  assert.equal(escaped.status, 404);
});

test("explains when the book is not built yet", async (t) => {
  const server = createApp({ book: fakeBook(null, "Permission denied (publickey)"), env: PROD });
  const base = await listen(server);
  t.after(() => close(server));
  const response = await fetch(`${base}/`, { headers: { [CERT_HEADER]: personal("member", "bob") } });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /Permission denied \(publickey\)/);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
});

test("metrics move to METRICS_PORT when it is set", async (t) => {
  resetAuthzMetrics();
  const app = createApp({ book: fakeBook(await siteDir(t)), env: { ...PROD, METRICS_PORT: "9464" } });
  const base = await listen(app);
  const metrics = createMetricsServer(app);
  const metricsBase = await listen(metrics);
  t.after(() => Promise.all([close(app), close(metrics)]));

  assert.equal((await fetch(`${base}/metrics`)).status, 404);
  await fetch(`${base}/`);
  const body = await (await fetch(`${metricsBase}/metrics`)).text();
  assert.match(body, /homelab_writing_book_built 1/);
  // 403 for the request without a certificate, 404 for /metrics on the app port.
  assert.match(body, /homelab_writing_http_requests_total\{status="4xx"\} 2/);
  assert.match(body, /homelab_authz_denied_total\{reason="unauthenticated",action="book.read"/);
});
