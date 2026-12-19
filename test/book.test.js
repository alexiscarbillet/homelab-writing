import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBook, discoverBooks, parseBookMeta, renderLibraryPage } from "../src/book.js";

const FAKE_MDBOOK = [process.execPath, fileURLToPath(new URL("../fixtures/fake-mdbook.mjs", import.meta.url))];

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function contentRepo(dir) {
  await mkdir(join(dir, "src"), { recursive: true });
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "test");
  await writeFile(join(dir, "book.toml"), "[book]\ntitle = \"Test\"\n");
  await writeFile(join(dir, "src", "introduction.md"), "first version");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "first");
}

async function commit(dir, file, text) {
  await writeFile(join(dir, "src", file), text);
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", file);
}

test("clones, builds, rebuilds on a new commit and keeps the last good build", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "writing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await contentRepo(repo);
  const book = createBook({ repo, workDir: join(root, "work"), mdbook: FAKE_MDBOOK });

  await book.sync();
  assert.equal(book.state.error, null);
  assert.match(await readFile(join(book.state.current, "index.html"), "utf8"), /first version/);
  const firstBuild = book.state.current;

  // Same commit: no rebuild.
  await book.sync();
  assert.equal(book.state.current, firstBuild);
  assert.equal(book.state.builds.success, 1);

  // New commit: new build, old directory removed.
  await commit(repo, "introduction.md", "second version");
  await book.sync();
  assert.notEqual(book.state.current, firstBuild);
  assert.equal(existsSync(firstBuild), false);
  assert.match(await readFile(join(book.state.current, "index.html"), "utf8"), /second version/);

  // Broken book: the error is reported, the last good build keeps serving.
  const good = book.state.current;
  await commit(repo, "FAIL.md", "broken");
  await book.sync();
  assert.equal(book.state.current, good);
  assert.match(book.state.error, /mdbook build failed/);
  assert.equal(book.state.builds.failure, 1);
  assert.match(book.metrics(), /homelab_writing_sync_error 1/);
  assert.match(book.metrics(), /homelab_writing_book_built 1/);
});

test("reports a missing repository without crashing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "writing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const book = createBook({ repo: join(root, "nope"), workDir: join(root, "work"), mdbook: FAKE_MDBOOK });
  await book.sync();
  assert.equal(book.state.current, null);
  assert.ok(book.state.error);
  assert.match(book.metrics(), /homelab_writing_syncs_total\{result="failure"\} 1/);
});

test("without CONTENT_REPO it waits and says why", async () => {
  const book = createBook({ repo: "", workDir: join(tmpdir(), "unused") });
  await book.sync();
  assert.equal(book.state.error, "CONTENT_REPO is not set");
});

test("refuses a branch that could be read as an option", () => {
  assert.throws(() => createBook({ repo: "x", branch: "--upload-pack=evil" }), /invalid CONTENT_BRANCH/);
});

test("builds multiple books with a library index and keeps the last good build on error", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "writing-multi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(join(repo, "alpha", "src"), { recursive: true });
  await mkdir(join(repo, "beta", "src"), { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "test");
  await writeFile(join(repo, "alpha", "book.toml"), '[book]\ntitle = "Alpha <Tale>"\nauthors = ["Alice"]\ndescription = "First story"\n');
  await writeFile(join(repo, "alpha", "src", "introduction.md"), "alpha v1");
  await writeFile(join(repo, "beta", "book.toml"), '[book]\ntitle = "Beta Book"\n');
  await writeFile(join(repo, "beta", "src", "introduction.md"), "beta v1");
  // Hidden / ignored folders with book.toml are skipped.
  await mkdir(join(repo, ".draft"), { recursive: true });
  await writeFile(join(repo, ".draft", "book.toml"), '[book]\ntitle = "Hidden"\n');
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "two books");

  const book = createBook({ repo, workDir: join(root, "work"), mdbook: FAKE_MDBOOK });
  await book.sync();
  assert.equal(book.state.error, null);
  assert.equal(book.state.books.length, 2);
  assert.match(book.metrics(), /homelab_writing_books_count 2/);

  const shelf = await readFile(join(book.state.current, "index.html"), "utf8");
  assert.match(shelf, /Alpha &lt;Tale&gt;/);
  assert.match(shelf, /href="\.\/alpha\/"/);
  assert.match(shelf, /href="\.\/beta\/"/);
  assert.doesNotMatch(shelf, /Hidden/);
  assert.match(await readFile(join(book.state.current, "alpha", "index.html"), "utf8"), /alpha v1/);
  assert.match(await readFile(join(book.state.current, "beta", "index.html"), "utf8"), /beta v1/);

  // A broken book keeps the previous build of all books online.
  const good = book.state.current;
  await writeFile(join(repo, "beta", "src", "FAIL.md"), "broken");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "break beta");
  await book.sync();
  assert.equal(book.state.current, good);
  assert.match(book.state.error, /mdbook build failed: \(beta\)/);
  assert.match(book.metrics(), /homelab_writing_sync_error 1/);
  assert.match(book.metrics(), /homelab_writing_books_count 2/);
});

test("errors clearly when a repository has no book.toml anywhere", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "writing-empty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "README.md"), "nothing yet");
  await assert.rejects(() => discoverBooks(root), /no book\.toml found/);
});

test("parseBookMeta and renderLibraryPage handle metadata and escaping", () => {
  const meta = parseBookMeta(
    '[book]\nauthors = ["Alice", "Bob"]\nlanguage = "en"\ntitle = "A \\"Quoted\\" Title"\ndescription = "Notes"\n\n[output.html]\ntitle = "Ignored"\n',
    "fallback"
  );
  assert.equal(meta.title, 'A "Quoted" Title');
  assert.deepEqual(meta.authors, ["Alice", "Bob"]);
  assert.equal(meta.description, "Notes");

  const fallback = parseBookMeta("[book]\nauthors = []\n", "my-slug");
  assert.equal(fallback.title, "my-slug");
  assert.deepEqual(fallback.authors, []);

  const html = renderLibraryPage([{ slug: "my-slug", title: "<b>Book</b>", authors: [], description: "" }]);
  assert.match(html, /1 book/);
  assert.match(html, /&lt;b&gt;Book&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>Book<\/b>/);
});
