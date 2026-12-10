// Stands in for `mdbook build <src> --dest-dir <out>` in tests: copies src/*.md to out/*.html.
// A chapter named FAIL.md makes the build fail, like a broken book would.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , command, src, flag, out] = process.argv;
if (command !== "build" || flag !== "--dest-dir") process.exit(2);
const chapters = join(src, "src");
if (existsSync(join(chapters, "FAIL.md"))) {
  console.error("error: chapter FAIL.md does not parse");
  process.exit(1);
}
mkdirSync(out, { recursive: true });
for (const name of readdirSync(chapters)) {
  if (name.endsWith(".md")) {
    const html = `<html><body>${readFileSync(join(chapters, name), "utf8")}</body></html>`;
    writeFileSync(join(out, name.replace(/\.md$/, ".html")), html);
  }
}
writeFileSync(join(out, "index.html"), readFileSync(join(out, "introduction.html")));
