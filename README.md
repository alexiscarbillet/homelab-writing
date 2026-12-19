# homelab-writing

Our writing as a library of books: Markdown in a private repository, rendered by [mdBook](https://rust-lang.github.io/mdBook/)
and served to the household behind certificate sign-in.

- **Multiple books:** put each book in its own top-level folder containing a `book.toml`. Each book
  is served at `/<folder>/` and a library index page is generated at `/`. If `book.toml` sits at the
  repository root instead, it renders as a single book at `/`.
- **Writing:** edit the private content repository in VS Code and push. The app fetches it every
  15 minutes and renders a new build when the commit changes.
- **Safe updates:** a build that fails keeps the previous version online; the error shows in the
  metrics (`homelab_writing_sync_error`) and the logs.
- **Read-only:** every personal certificate (admin or member) can read; device certificates get 403.

This repository holds only the app. Nothing in it is private.

## How it works

| Piece | Where |
| --- | --- |
| Fetch + build loop | [src/book.js](src/book.js): shallow `git fetch` over SSH with a read-only deploy key, `mdbook build` into a new directory, switch, delete the old one |
| Web server | [src/app.js](src/app.js): static files from the current build, `/healthz`, `/metrics` (on `METRICS_PORT` in the cluster) |
| Sign-in | [src/identity.js](src/identity.js), shared with the other homelab apps |
| Image | [Dockerfile](Dockerfile): Node 24 Alpine, git, OpenSSH client, mdBook from the release archive with a pinned SHA-256 |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CONTENT_REPO` | (none) | `git@github.com:<owner>/<repo>.git` of the book |
| `CONTENT_BRANCH` | `main` | Branch to render |
| `CONTENT_SSH_KEY` | (none) | Private deploy key (read-only), from a Secret |
| `KNOWN_HOSTS` | github.com's ed25519 key | Trusted SSH host keys |
| `SYNC_INTERVAL_SECONDS` | `900` | Fetch interval (minimum 10) |
| `WORK_DIR` | `/work` | Writable folder for the clone and the builds |
| `IDENTITY_REQUIRED` | (unset) | `true` in the cluster: trust only Traefik's certificate header |
| `DEV_IDENTITY` | (unset) | Locally, e.g. `member:bob` |

## Run locally

```sh
npm ci
DEV_IDENTITY=member:bob CONTENT_REPO=/path/to/a/local/book WORK_DIR=./work npm start
```

`mdbook` must be on the PATH. Tests use a stand-in (`fixtures/fake-mdbook.mjs`): `npm test`.

## Deployment

`homelab-gitops/apps/writing`: the shared `homelab-app` chart, an emptyDir for `/work`, egress to
GitHub on port 22 only, and the deploy key as a SealedSecret.
