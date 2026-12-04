# Build frontend
FROM node:22-slim AS web-builder
RUN corepack enable && corepack prepare pnpm@latest --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile
COPY apps/web/ apps/web/
RUN pnpm --filter @typst-editor/web build

# Typst CLI, used by the server to render template thumbnails.
# Pinned to 0.14.2, the Typst version inside the browser compiler (typst.ts
# 0.7.0-rc2), so thumbnails match what users see in the editor. Static musl
# build from the official GitHub release, checked against the sha256 digests
# in the release metadata. When typst.ts moves, bump the version and both
# digests together.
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

# Production
FROM node:22-slim
RUN corepack enable && corepack prepare pnpm@latest --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile

COPY --from=web-builder /app/apps/web/dist apps/web/dist
COPY apps/server/ apps/server/
COPY templates/ templates/
COPY --from=typst-cli /usr/local/bin/typst /usr/local/bin/typst

ENV NODE_ENV=production
ENV PORT=3000
ENV TYPST_FONT_DIR=/app/apps/web/dist/fonts/typst
ENV TEMPLATES_DIR=/app/templates
EXPOSE 3000

CMD ["pnpm", "--filter", "@typst-editor/server", "start"]
