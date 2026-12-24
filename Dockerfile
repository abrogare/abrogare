# syntax=mirror.gcr.io/docker/dockerfile:1.7

# Base image matches package.json's exact pinned playwright version (multi-arch amd64 + arm64,
# Node 26, Chromium pre-installed at /ms-playwright, and built-in non-root `pwuser`).
# Split bws download, production-only node_modules, and TypeScript compilation into dedicated
# stages so:
#   1. Code-only deploys reuse cached `bws`, `deps-prod` (`node_modules`), and `builder` devDeps
#      (no post-source `npm prune` busting the runtime `COPY --chown node_modules` layer).
#   2. `builder` chains `FROM deps-prod` so BuildKit never runs two `npm ci` processes in parallel
#      on low-RAM 4-core hosts, while bounding sockets and V8 heap to avoid swap thrashing.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199 AS bws_installer

ARG TARGETARCH
ARG BWS_VERSION=2.1.0
ARG BWS_SHA256_AMD64=ba8233c3a4aee5d43e3c73bbd04d99e9bc5aba13bbbfd06d89b073abe732b860
ARG BWS_SHA256_ARM64=18253757286e119d450133a87eb463bf8c1ce418ce24c834f4f250d60cba6f9e

# Install the official Bitwarden Secrets Manager CLI (`bws`) with strict SHA-256 verification
# so BWS-backed household stores work inside the container without weakening supply-chain safety.
RUN set -eu; \
    apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*; \
    case "${TARGETARCH}" in \
      amd64) BWS_ARCH="x86_64-unknown-linux-gnu"; BWS_SHA256="${BWS_SHA256_AMD64}" ;; \
      arm64) BWS_ARCH="aarch64-unknown-linux-gnu"; BWS_SHA256="${BWS_SHA256_ARM64}" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    BWS_ZIP="bws-${BWS_ARCH}-${BWS_VERSION}.zip"; \
    curl -fsSL "https://github.com/bitwarden/sdk-sm/releases/download/bws-v${BWS_VERSION}/${BWS_ZIP}" -o "/tmp/${BWS_ZIP}"; \
    echo "${BWS_SHA256}  /tmp/${BWS_ZIP}" | sha256sum -c -; \
    unzip -q "/tmp/${BWS_ZIP}" -d /tmp/bws-extract; \
    install -m 0755 /tmp/bws-extract/bws /usr/local/bin/bws; \
    rm -rf "/tmp/${BWS_ZIP}" /tmp/bws-extract

# Pre-bake the AGPL-3.0 local reCAPTCHA v2 ONNX tile classifier (19.5 MB) with strict
# SHA-256 verification so containers solve reCAPTCHA v2 offline with zero runtime download.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199 AS recaptcha_model_installer

ARG RECAPTCHA_MODEL_URL="https://huggingface.co/VeyraAgent/cf-solver-models/resolve/main/solvers/recaptcha/models/recaptcha_cls_s.onnx"
ARG RECAPTCHA_MODEL_SHA256="164a4935030fe88cb6b7d56abe06b6572d1a85a7fcbecc4a7edeff4b166d987d"

RUN set -eu; \
    install -d -m 0755 /models; \
    curl -fsSL "${RECAPTCHA_MODEL_URL}" -o /models/recaptcha_cls_s.onnx; \
    echo "${RECAPTCHA_MODEL_SHA256}  /models/recaptcha_cls_s.onnx" | sha256sum -c -; \
    chmod 0444 /models/recaptcha_cls_s.onnx

FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199 AS deps_prod

ARG TARGETARCH

WORKDIR /app

# Skip onnxruntime-node's postinstall NuGet CUDA/TensorRT GPU download (~350 MB on
# linux/x64) since Abrogare runs CPU-only ONNX inference inside the container.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    ONNXRUNTIME_NODE_INSTALL=skip \
    NODE_OPTIONS="--max-old-space-size=1024"

COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
COPY packages/core/package.json ./packages/core/
COPY apps/web/package.json ./apps/web/

RUN set -eu; \
    npm ci --omit=dev --no-audit --no-fund --maxsockets=4; \
    case "${TARGETARCH}" in \
      amd64) ORT_ARCH="x64" ;; \
      arm64) ORT_ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH for onnxruntime-node prune: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    for napi_dir in node_modules/onnxruntime-node/bin/napi-v*; do \
      [ -d "$napi_dir" ] || continue; \
      rm -rf "$napi_dir/darwin" "$napi_dir/win32"; \
      if [ -d "$napi_dir/linux" ]; then \
        for arch_dir in "$napi_dir/linux"/*; do \
          [ -d "$arch_dir" ] || continue; \
          if [ "$(basename "$arch_dir")" != "${ORT_ARCH}" ]; then \
            rm -rf "$arch_dir"; \
          fi; \
        done; \
      fi; \
    done

FROM deps_prod AS builder

RUN npm ci --no-audit --no-fund --maxsockets=4

COPY packages/core/tsconfig.json ./packages/core/
COPY packages/core/src ./packages/core/src
COPY packages/core/data ./packages/core/data
COPY apps/web/tsconfig.json ./apps/web/
COPY apps/web/src ./apps/web/src
COPY apps/web/public ./apps/web/public

RUN npm run build --workspace=@abrogare/core \
 && npm run build --workspace=@abrogare/web

FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199 AS runtime

LABEL org.opencontainers.image.title="Abrogare" \
      org.opencontainers.image.description="Abrogare — Privacy as a Right. Local-first personal data broker removal tool" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/abrogare/abrogare"

WORKDIR /app

# Persist local encrypted stores (/data/household.enc.json), persisted TLS cert/key
# (/data/tls/server.crt + server.key), local run logs, and BWS non-PII run logs inside /data.
# Install `tzdata` so OS-level `TZ` (date, Chromium, glibc) honors local timezones
# alongside Node ICU, and ensure Xvfb is present for the built-in patchright solver.
# Strip package-manager CLIs (npm/npx/corepack) from the runtime image — the container runs
# pre-built JS directly via `node`, eliminating unused tooling and bundled npm/tar CVEs.
RUN set -eu; \
    EXTRA_PKGS="tzdata"; \
    if ! command -v Xvfb >/dev/null 2>&1; then EXTRA_PKGS="$EXTRA_PKGS xvfb"; fi; \
    DEBIAN_FRONTEND=noninteractive apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $EXTRA_PKGS \
    && rm -rf /var/lib/apt/lists/* \
 && install -d -m 0700 -o pwuser -g pwuser /data /data/.abrogare /data/tls \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=bws_installer /usr/local/bin/bws /usr/local/bin/bws
COPY --from=recaptcha_model_installer /models/recaptcha_cls_s.onnx /app/models/recaptcha_cls_s.onnx
COPY --from=deps_prod --chown=pwuser:pwuser /app/package.json ./
COPY --from=deps_prod --chown=pwuser:pwuser /app/node_modules ./node_modules
COPY --from=deps_prod --chown=pwuser:pwuser /app/packages/core/package.json ./packages/core/
COPY --from=deps_prod --chown=pwuser:pwuser /app/apps/web/package.json ./apps/web/
COPY --from=builder --chown=pwuser:pwuser /app/packages/core/dist ./packages/core/dist
COPY --from=builder --chown=pwuser:pwuser /app/packages/core/data ./packages/core/data
COPY --from=builder --chown=pwuser:pwuser /app/apps/web/dist ./apps/web/dist
COPY --from=builder --chown=pwuser:pwuser /app/apps/web/public ./apps/web/public

ENV NODE_ENV=production \
    HOME=/data \
    ABROGARE_WEB_HOST=0.0.0.0 \
    ABROGARE_WEB_PORT=4173 \
    ABROGARE_WEB_STORE_PATH=/data/household.enc.json \
    ABROGARE_TLS=auto \
    ABROGARE_TLS_DIR=/data/tls \
    ABROGARE_RECAPTCHA_MODEL_PATH=/app/models/recaptcha_cls_s.onnx

VOLUME ["/data"]
EXPOSE 4173

# Never run Chromium as root or pass --no-sandbox.
USER pwuser

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["sh", "-c", "CERT_DIR=\"${ABROGARE_TLS_DIR:-${OPTOUTOS_TLS_DIR:-$(dirname \"${ABROGARE_WEB_STORE_PATH:-${OPTOUTOS_WEB_STORE_PATH:-/data/household.enc.json}}\")/tls}}\"; CERT=\"${CERT_DIR}/server.crt\"; if [ -z \"${NODE_EXTRA_CA_CERTS:-}\" ] && [ -z \"${ABROGARE_TLS_CERT:-${OPTOUTOS_TLS_CERT:-}}\" ] && [ -f \"$CERT\" ]; then NODE_EXTRA_CA_CERTS=\"$CERT\" exec node apps/web/dist/healthcheck.js; else exec node apps/web/dist/healthcheck.js; fi"]

CMD ["node", "apps/web/dist/cli.js"]
