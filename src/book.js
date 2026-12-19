// Keeps rendered copies of the books. Every SYNC_INTERVAL_SECONDS (default 15 minutes) the content
// repository is fetched (shallow, one branch); when its commit changes, `mdbook build` renders it
// into a new directory and the app switches to it. A repository with book.toml at its root renders
// as a single book at /; otherwise every top-level folder containing a book.toml is rendered to
// /<folder>/ with a generated library index page at /. The previous build keeps serving until the
// new one succeeds, so a broken push never takes the books offline: the error shows in the metrics
// and the logs instead.
//
// The repository is private: CONTENT_SSH_KEY holds a read-only deploy key (homelab-gitops
// SealedSecret), written to WORK_DIR/.ssh with mode 0600. Only github.com's published ed25519 host
// key is trusted (KNOWN_HOSTS overrides it, for tests or another host).

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// https://api.github.com/meta ssh_keys (checked 2026-12-10).
export const GITHUB_KNOWN_HOSTS =
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n";

const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;
const BOOK_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const IGNORED_DIRS = new Set(["book", "node_modules"]);

function log(level, event, fields = {}) {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error" || level === "warn") console.error(line); else console.log(line);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function unquoteTomlString(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

// Reads title, optional description, and optional authors from the [book] section of book.toml.
export function parseBookMeta(tomlText, fallbackTitle) {
  let inBook = false;
  let title = fallbackTitle;
  let description = "";
  let authors = [];

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inBook = line.slice(1, -1).trim() === "book";
      continue;
    }
    if (!inBook) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "title") {
      const parsed = unquoteTomlString(value);
      if (parsed) title = parsed;
    } else if (key === "description") {
      const parsed = unquoteTomlString(value);
      if (parsed) description = parsed;
    } else if (key === "authors" && value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      if (inner) {
        authors = inner
          .split(",")
          .map((item) => unquoteTomlString(item))
          .filter(Boolean);
      }
    }
  }
  return { title, description, authors };
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function discoverBooks(contentDir) {
  if (await isFile(join(contentDir, "book.toml"))) {
    const meta = parseBookMeta(await readFile(join(contentDir, "book.toml"), "utf8"), "Book");
    return { mode: "single", books: [{ slug: "", dir: contentDir, ...meta }] };
  }

  const entries = await readdir(contentDir, { withFileTypes: true });
  const books = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.startsWith(".") || IGNORED_DIRS.has(name)) continue;
    const dir = join(contentDir, name);
    const tomlPath = join(dir, "book.toml");
    if (!(await isFile(tomlPath))) continue;
    if (!BOOK_SLUG.test(name)) {
      log("warn", "book_skipped_invalid_slug", { slug: name });
      continue;
    }
    const meta = parseBookMeta(await readFile(tomlPath, "utf8"), name);
    books.push({ slug: name, dir, ...meta });
  }
  if (books.length === 0) {
    throw new Error("no book.toml found at repository root or in any top-level folder");
  }
  books.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
  return { mode: "multi", books };
}

export function renderLibraryPage(books) {
  const countLabel = books.length === 1 ? "1 book" : `${books.length} books`;
  const cards = books.map((book) => {
    const href = `./${encodeURIComponent(book.slug)}/`;
    const authors = book.authors.length ? `<p class="meta">${escapeHtml(book.authors.join(", "))}</p>` : "";
    const desc = book.description ? `<p class="desc">${escapeHtml(book.description)}</p>` : "";
    return `      <a class="card" href="${href}">
        <h2>${escapeHtml(book.title)}</h2>
        ${authors}
        ${desc}
        <p class="slug">/${escapeHtml(book.slug)}/</p>
      </a>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Library</title>
  <style>
    :root { color-scheme: light dark; --bg: #fafaf8; --fg: #1d1d1b; --muted: #62625c; --card: #ffffff; --border: #e2e2dc; --accent: #2f5d50; }
    @media (prefers-color-scheme: dark) { :root { --bg: #16171a; --fg: #ecece8; --muted: #a0a099; --card: #1f2125; --border: #32353b; --accent: #7ec4b0; } }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--fg); font-family: Georgia, "Times New Roman", serif; line-height: 1.5; }
    main { max-width: 56rem; margin: 0 auto; padding: 3.5rem 1.5rem 4rem; }
    header { margin-bottom: 2.25rem; border-bottom: 1px solid var(--border); padding-bottom: 1rem; }
    h1 { margin: 0; font-size: 2rem; font-weight: 600; letter-spacing: -0.02em; }
    .subtitle { margin: 0.35rem 0 0; color: var(--muted); font-family: system-ui, sans-serif; font-size: 0.9rem; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 1rem; }
    .card { display: flex; flex-direction: column; padding: 1.25rem 1.35rem; background: var(--card); border: 1px solid var(--border); border-radius: 0.5rem; color: inherit; text-decoration: none; transition: border-color 0.15s ease, transform 0.15s ease; }
    .card:hover, .card:focus-visible { border-color: var(--accent); transform: translateY(-2px); outline: none; }
    .card h2 { margin: 0; font-size: 1.2rem; font-weight: 600; color: var(--fg); }
    .meta { margin: 0.35rem 0 0; color: var(--muted); font-family: system-ui, sans-serif; font-size: 0.85rem; }
    .desc { margin: 0.6rem 0 0; color: var(--fg); font-size: 0.95rem; }
    .slug { margin: auto 0 0; padding-top: 0.9rem; color: var(--accent); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Library</h1>
      <p class="subtitle">${escapeHtml(countLabel)}</p>
    </header>
    <section class="grid" aria-label="Books">
${cards}
    </section>
  </main>
</body>
</html>
`;
}

export function createBook({
  repo = process.env.CONTENT_REPO ?? "",
  branch = process.env.CONTENT_BRANCH ?? "main",
  workDir = process.env.WORK_DIR ?? "/work",
  sshKey = process.env.CONTENT_SSH_KEY ?? "",
  knownHosts = process.env.KNOWN_HOSTS ?? GITHUB_KNOWN_HOSTS,
  mdbook = process.env.MDBOOK_BIN ?? "mdbook", // or [command, ...args] (tests)
  git = process.env.GIT_BIN ?? "git",
  timeoutMs = 120_000
} = {}) {
  if (!BRANCH.test(branch) || branch.startsWith("-")) {
    throw new Error(`invalid CONTENT_BRANCH: ${branch}`);
  }
  const contentDir = join(workDir, "content");
  const state = {
    current: null, // directory of the build being served
    commit: null,
    books: [], // [{ slug, title }] for the currently served build
    builtAt: 0,
    lastSyncAt: 0,
    lastSuccessAt: 0,
    error: repo ? null : "CONTENT_REPO is not set",
    syncs: { success: 0, failure: 0 },
    builds: { success: 0, failure: 0 }
  };
  let running = null;
  let timer = null;

  async function gitEnv() {
    const env = { ...process.env, HOME: workDir, GIT_TERMINAL_PROMPT: "0" };
    if (!sshKey) return env;
    const sshDir = join(workDir, ".ssh");
    await mkdir(sshDir, { recursive: true, mode: 0o700 });
    const keyPath = join(sshDir, "id_ed25519");
    const hostsPath = join(sshDir, "known_hosts");
    // The Secret's value may lack the final newline, which ssh requires.
    await writeFile(keyPath, sshKey.endsWith("\n") ? sshKey : `${sshKey}\n`, { mode: 0o600 });
    await writeFile(hostsPath, knownHosts, { mode: 0o600 });
    env.GIT_SSH_COMMAND = `ssh -i ${keyPath} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${hostsPath} -o BatchMode=yes`;
    return env;
  }

  async function sync() {
    if (!repo) return state;
    state.lastSyncAt = Date.now();
    const env = await gitEnv();
    const opts = { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 };
    try {
      if (!existsSync(join(contentDir, ".git"))) {
        await rm(contentDir, { recursive: true, force: true });
        await run(git, ["clone", "--quiet", "--depth", "1", "--single-branch", "--branch", branch, "--", repo, contentDir], opts);
      } else {
        await run(git, ["-C", contentDir, "fetch", "--quiet", "--depth", "1", "origin", branch], opts);
        await run(git, ["-C", contentDir, "reset", "--quiet", "--hard", "FETCH_HEAD"], opts);
      }
      const { stdout } = await run(git, ["-C", contentDir, "rev-parse", "HEAD"], opts);
      const commit = stdout.trim();
      if (!COMMIT.test(commit)) throw new Error(`unexpected commit id: ${commit.slice(0, 80)}`);
      state.syncs.success += 1;

      if (commit !== state.commit || !state.current) {
        const out = join(workDir, `build-${commit.slice(0, 12)}-${Date.now()}`);
        let builtBooks = [];
        try {
          const { mode, books } = await discoverBooks(contentDir);
          const [cmd, ...pre] = Array.isArray(mdbook) ? mdbook : [mdbook];
          if (mode === "single") {
            await run(cmd, [...pre, "build", contentDir, "--dest-dir", out], opts);
          } else {
            await mkdir(out, { recursive: true });
            for (const book of books) {
              try {
                await run(cmd, [...pre, "build", book.dir, "--dest-dir", join(out, book.slug)], opts);
              } catch (error) {
                throw new Error(`(${book.slug}): ${(error.stderr || error.message).toString().trim().slice(-400)}`);
              }
            }
            await writeFile(join(out, "index.html"), renderLibraryPage(books), "utf8");
          }
          builtBooks = books.map(({ slug, title }) => ({ slug, title }));
        } catch (error) {
          state.builds.failure += 1;
          await rm(out, { recursive: true, force: true });
          throw new Error(`mdbook build failed: ${String(error.stderr || error.message).trim().slice(-500)}`);
        }
        const previous = state.current;
        state.current = out;
        state.commit = commit;
        state.books = builtBooks;
        state.builtAt = Date.now();
        state.builds.success += 1;
        log("info", "book_built", { commit, books: builtBooks.length });
        if (previous) await rm(previous, { recursive: true, force: true });
      }
      state.error = null;
      state.lastSuccessAt = Date.now();
    } catch (error) {
      if (!String(error.message).startsWith("mdbook build failed")) state.syncs.failure += 1;
      // git's stderr may echo the repository URL, never the key; keep it short.
      state.error = String(error.stderr || error.message).trim().slice(-500);
      log("error", "book_sync_failed", { error: state.error });
    }
    return state;
  }

  // One sync at a time: a slow fetch is not stacked by the timer.
  function syncOnce() {
    if (!running) running = sync().finally(() => { running = null; });
    return running;
  }

  function start(intervalMs = Number.parseInt(process.env.SYNC_INTERVAL_SECONDS ?? "900", 10) * 1000) {
    syncOnce();
    timer = setInterval(syncOnce, Math.max(intervalMs, 10_000));
    timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function metrics() {
    const sec = (ms) => (ms / 1000).toFixed(3);
    return [
      "# HELP homelab_writing_book_built Whether a rendered book is being served.",
      "# TYPE homelab_writing_book_built gauge",
      `homelab_writing_book_built ${state.current ? 1 : 0}`,
      "# HELP homelab_writing_books_count Number of books in the served build.",
      "# TYPE homelab_writing_books_count gauge",
      `homelab_writing_books_count ${state.current ? state.books.length : 0}`,
      "# HELP homelab_writing_sync_error Whether the last sync or build failed.",
      "# TYPE homelab_writing_sync_error gauge",
      `homelab_writing_sync_error ${state.error ? 1 : 0}`,
      "# HELP homelab_writing_last_success_timestamp_seconds Last sync that ended with the latest commit rendered.",
      "# TYPE homelab_writing_last_success_timestamp_seconds gauge",
      `homelab_writing_last_success_timestamp_seconds ${sec(state.lastSuccessAt)}`,
      "# HELP homelab_writing_built_timestamp_seconds When the served build was rendered.",
      "# TYPE homelab_writing_built_timestamp_seconds gauge",
      `homelab_writing_built_timestamp_seconds ${sec(state.builtAt)}`,
      "# HELP homelab_writing_syncs_total Fetches of the content repository, by result.",
      "# TYPE homelab_writing_syncs_total counter",
      `homelab_writing_syncs_total{result="success"} ${state.syncs.success}`,
      `homelab_writing_syncs_total{result="failure"} ${state.syncs.failure}`,
      "# HELP homelab_writing_builds_total mdbook builds, by result.",
      "# TYPE homelab_writing_builds_total counter",
      `homelab_writing_builds_total{result="success"} ${state.builds.success}`,
      `homelab_writing_builds_total{result="failure"} ${state.builds.failure}`,
      ""
    ].join("\n");
  }

  return { state, sync: syncOnce, start, stop, metrics };
}
