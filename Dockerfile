# pnpm comes from corepack, at the exact version (and sha512) pinned by
# "packageManager" in the root package.json, the one place the version is set.
# Only the manifests and the lockfile are copied here, so the installs below
# stay cached until one of them changes. pnpm also records the pinned version
# in pnpm-lock.yaml. Some pnpm commands (`pnpm --version`, for one) quietly
# add it there when it is missing, but a frozen install fails instead, so in
# each stage the frozen install is the first pnpm command.
FROM node:22-slim AS pnpm-base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/

# Build frontend
FROM pnpm-base AS web-builder
# apps/web links the pinned, verified compiler from wasm/dist (D-027).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY wasm/typst-ts-compiler/ wasm/typst-ts-compiler/
RUN bash wasm/typst-ts-compiler/fetch.sh && test -f wasm/dist/typst-ts-web-compiler/FETCHED.json
RUN pnpm install --frozen-lockfile
COPY apps/web/ apps/web/
RUN pnpm --filter @typst-editor/web build

# The server as the final image runs it: production dependencies only (no
# dev dependencies, nothing of the web app's), its TypeScript source (run by
# tsx, a production dependency) and the templates. pnpm's node_modules use
# relative symlinks, so /app/node_modules and /app/apps/server/node_modules
# are copied together and keep these paths.
FROM pnpm-base AS server
# The workspace lockfile links the web package's compiler, so the link target
# must exist for this install too.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY wasm/typst-ts-compiler/ wasm/typst-ts-compiler/
RUN bash wasm/typst-ts-compiler/fetch.sh && test -f wasm/dist/typst-ts-web-compiler/FETCHED.json
RUN pnpm install --frozen-lockfile --prod --filter @typst-editor/server
COPY apps/server/tsconfig.json apps/server/
COPY apps/server/src/ apps/server/src/
COPY templates/ templates/
# Readable by the node user whatever the build host's umask.
RUN chmod -R a+rX apps/server/package.json apps/server/tsconfig.json apps/server/src templates

# Typst CLI, used by the server to render template thumbnails.
# Pinned to 0.14.2, the Typst version inside the browser compiler (typst.ts
# 0.7.0-rc2), so thumbnails match what users see in the editor. Static musl
# build from the official GitHub release, checked against the sha256 digests
# in the release metadata. When typst.ts moves, bump the version and both
# digests together. CI reads these ARG lines to install the same CLI.
FROM node:22-slim AS typst-cli
ARG TARGETARCH
ARG TYPST_VERSION=0.14.2
ARG TYPST_SHA256_AMD64=a6044cbad2a954deb921167e257e120ac0a16b20339ec01121194ff9d394996d
ARG TYPST_SHA256_ARM64=491b101aa40a3a7ea82a3f8a6232cabb4e6a7e233810082e5ac812d43fdcd47a
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) triple=x86_64-unknown-linux-musl; sha="$TYPST_SHA256_AMD64" ;; \
      arm64) triple=aarch64-unknown-linux-musl; sha="$TYPST_SHA256_ARM64" ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/typst.tar.xz "https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-${triple}.tar.xz"; \
    echo "${sha}  /tmp/typst.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/typst.tar.xz -C /tmp; \
    install -m 0755 "/tmp/typst-${triple}/typst" /usr/local/bin/typst; \
    typst --version

# Production: no pnpm, no build tools. Everything under /app is root-owned
# and read-only to the server, which runs as the image's `node` user
# (uid/gid 1000); docker-entrypoint.sh drops to it. It writes only to the
# data directory, which is made node's here, so a new named volume mounted
# there starts out node's too.
FROM node:22-slim
ENV NODE_ENV=production \
    PORT=3000 \
    TYPST_FONT_DIR=/app/apps/web/dist/fonts/typst \
    TEMPLATES_DIR=/app/templates
COPY --from=typst-cli /usr/local/bin/typst /usr/local/bin/typst
COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/typst-editor-entrypoint
COPY --from=server /app/node_modules /app/node_modules
COPY --from=server /app/apps/server /app/apps/server
COPY --from=server /app/templates /app/templates
COPY --from=web-builder /app/apps/web/dist /app/apps/web/dist
RUN install -d -o node -g node /app/apps/server/data

# The server serves ../web/dist relative to its working directory.
WORKDIR /app/apps/server
EXPOSE 3000

# Startup seeds the templates before the server listens; thumbnails render in
# the background afterwards and do not hold up the check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/usr/local/bin/typst-editor-entrypoint"]
CMD ["node", "--import", "tsx", "src/index.ts"]
