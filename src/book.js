// Keeps a rendered copy of the book. Every SYNC_INTERVAL_SECONDS (default 15 minutes) the content
// repository is fetched (shallow, one branch); when its commit changes, `mdbook build` renders it
// into a new directory and the app switches to it. The previous build keeps serving until the new one succeeds, so a broken push
// never takes the book offline: the error shows in the metrics and the logs instead.
//
// The repository is private: CONTENT_SSH_KEY holds a read-only deploy key (homelab-gitops
// SealedSecret), written to WORK_DIR/.ssh with mode 0600. Only github.com's published ed25519 host
// key is trusted (KNOWN_HOSTS overrides it, for tests or another host).

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// https://api.github.com/meta ssh_keys (checked 2026-12-10).
export const GITHUB_KNOWN_HOSTS =
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n";

const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;

function log(level, event, fields = {}) {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error" || level === "warn") console.error(line); else console.log(line);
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
        try {
          const [cmd, ...pre] = Array.isArray(mdbook) ? mdbook : [mdbook];
          await run(cmd, [...pre, "build", contentDir, "--dest-dir", out], opts);
        } catch (error) {
          state.builds.failure += 1;
          await rm(out, { recursive: true, force: true });
          throw new Error(`mdbook build failed: ${(error.stderr || error.message).toString().trim().slice(-500)}`);
        }
        const previous = state.current;
        state.current = out;
        state.commit = commit;
        state.builtAt = Date.now();
        state.builds.success += 1;
        log("info", "book_built", { commit });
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
