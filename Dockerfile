FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54

ENV NODE_ENV=production \
    PORT=8080 \
    WORK_DIR=/work

WORKDIR /app

# Runtime dependencies: OpenTelemetry tracing (tracing.mjs). Installed before npm is removed below.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# mdBook from the official release archive, checked against a pinned SHA-256 (it publishes no
# checksum file). Upgrade: MDBOOK_VERSION and the archive's sha256sum.
ARG MDBOOK_VERSION=0.5.4
ARG MDBOOK_SHA256=5222beabd3e37dc5be0d18ff99b79058469354db5c220153a1b92db5ba12be89

# git + ssh fetch the private content repository; runtime needs only node otherwise: drop
# npm/npx/corepack/yarn (their bundled packages were Trivy findings) and apply Alpine updates.
RUN apk upgrade --no-cache \
 && apk add --no-cache git openssh-client-default \
 && wget -qO /tmp/mdbook.tgz "https://github.com/rust-lang/mdBook/releases/download/v${MDBOOK_VERSION}/mdbook-v${MDBOOK_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
 && echo "${MDBOOK_SHA256}  /tmp/mdbook.tgz" | sha256sum -c - \
 && tar -xzf /tmp/mdbook.tgz -C /usr/local/bin mdbook \
 && rm /tmp/mdbook.tgz \
 && mdbook --version \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /work && chown 1000:1000 /work

COPY --chown=1000:1000 server.js tracing.mjs ./
COPY --chown=1000:1000 src ./src

USER 1000:1000

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# tracing.mjs is a no-op unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set (Helm chart).
CMD ["node", "--import", "./tracing.mjs", "server.js"]
