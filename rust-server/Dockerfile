# The Rust server image (D-033). Build from the repo root:
#   docker build -f rust-server/Dockerfile .
# Same volume path, uid/gid 1000 and entrypoint semantics as the retired Node
# image (the Node server was retired in cut-over step 7, D-229).
# No Node, curl or OpenSSL at run time.

FROM node:22-slim AS pnpm-base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY tests/parity/package.json tests/parity/
COPY patches/ patches/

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

# The server binary. --locked: the build fails if Cargo.lock is out of date.
FROM rust:1.99-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd AS rust-builder
WORKDIR /build
COPY rust-server/ rust-server/
RUN cargo build --locked --release --manifest-path rust-server/Cargo.toml \
    && install -m 0755 rust-server/target/release/typst-editor-server /usr/local/bin/typst-editor-server

# Typst CLI, used by the server to render template thumbnails.
# Pinned to 0.14.2, the Typst version inside the browser compiler (typst.ts
# 0.7.0-rc2), so thumbnails match what users see in the editor. Static musl
# build from the official GitHub release, checked against the sha256 digests
# in the release metadata. When typst.ts moves, bump the version and both
# digests together. CI reads these ARG lines: the docker-rust job checks the image's CLI version
# against TYPST_VERSION here, and the templates job installs the CLI from these lines.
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

# Production: the server runs as `app` (uid/gid 1000); docker-entrypoint.sh
# drops to it. Everything under /app is root-owned and read-only to the
# server, which writes only to the data directory (made 1000's here, so a new
# named volume mounted there starts out 1000's too).
FROM debian:bookworm-slim
# /app/apps/server/data and WORKDIR /app/apps/server are kept from the retired
# Node image: production's existing data volume is mounted at that path.
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/apps/server/data \
    TYPST_FONT_DIR=/app/apps/web/dist/fonts/typst \
    TEMPLATES_DIR=/app/templates \
    WEB_DIST=/app/apps/web/dist
RUN groupadd --gid 1000 app \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/app --shell /usr/sbin/nologin app
COPY --from=typst-cli /usr/local/bin/typst /usr/local/bin/typst
COPY --chmod=0755 rust-server/docker-entrypoint.sh /usr/local/bin/typst-editor-entrypoint
COPY --from=rust-builder /usr/local/bin/typst-editor-server /usr/local/bin/typst-editor-server
COPY templates/ /app/templates/
COPY --from=web-builder /app/apps/web/dist /app/apps/web/dist
RUN chmod -R a+rX /app/templates /app/apps/web/dist \
    && install -d -o 1000 -g 1000 /app/apps/server/data

# Relative defaults resolve against the working directory, as in the Node image
# (kept for the existing data volume).
WORKDIR /app/apps/server
EXPOSE 3000

# Startup seeds the templates before the server listens; thumbnails render in
# the background afterwards and do not hold up the check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["typst-editor-server", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/typst-editor-entrypoint"]
CMD ["typst-editor-server"]
