ARG DOCKER_REGISTRY=docker.m.daocloud.io/library
ARG RUST_VERSION=1.100.1
ARG ALPINE_VERSION=3.22
# Dependency caching strategy for the build stage:
#   layer (default): manifest-only stub pre-build in a layer (CI type=gha cache,
#                    Compose, legacy builders).
#   cache:           BuildKit target/registry cache mounts (fast local incremental
#                    builds across source edits, branch switches and version bumps).
# Local builds via make build-server / scripts/docker/build.sh pass cache.
ARG RUST_BUILD_STAGE=layer

FROM ${DOCKER_REGISTRY}/rust:${RUST_VERSION}-alpine AS rust-base
WORKDIR /src/server-rs

# Default to Aliyun's sparse crates.io mirror for local builds; pass an empty
# CARGO_REGISTRY_MIRROR to use crates.io directly or another sparse index URL.
ARG CARGO_REGISTRY_MIRROR=sparse+https://mirrors.aliyun.com/crates.io-index/
RUN mkdir -p "${CARGO_HOME:-/usr/local/cargo}" \
    && if [ -n "${CARGO_REGISTRY_MIRROR}" ]; then \
        printf '%s\n' \
            '[source.crates-io]' \
            'replace-with = "mirror"' \
            '' \
            '[source.mirror]' \
            "registry = \"${CARGO_REGISTRY_MIRROR}\"" \
            > "${CARGO_HOME:-/usr/local/cargo}/config.toml"; \
    fi

# --- layer: manifest-only dependency pre-compilation in a self-contained layer ---
FROM rust-base AS build-layer
# Pre-fetch and pre-compile dependencies from manifests and stub crate targets
# in a manifest-only layer. Application source edits then only recompile the
# workspace crates instead of rebuilding every third-party dependency.
COPY server-rs/Cargo.toml server-rs/Cargo.lock ./
COPY server-rs/crates/adapter/Cargo.toml crates/adapter/Cargo.toml
COPY server-rs/crates/app/Cargo.toml crates/app/Cargo.toml
COPY server-rs/crates/cli/Cargo.toml crates/cli/Cargo.toml
COPY server-rs/crates/domain/Cargo.toml crates/domain/Cargo.toml
COPY server-rs/crates/infrastructure/Cargo.toml crates/infrastructure/Cargo.toml
COPY server-rs/crates/preview-worker/Cargo.toml crates/preview-worker/Cargo.toml
COPY server-rs/crates/process-metrics/Cargo.toml crates/process-metrics/Cargo.toml
COPY server-rs/crates/protocol/Cargo.toml crates/protocol/Cargo.toml
COPY server-rs/crates/server/Cargo.toml crates/server/Cargo.toml
COPY server-rs/crates/server/build.rs crates/server/build.rs
# All nine crates declare src/lib.rs; only cli, preview-worker and server also
# declare src/main.rs. Keep stubs aligned with real targets so Cargo target
# auto-discovery matches the final build.
RUN set -eu; \
    for crate in adapter app cli domain infrastructure preview-worker process-metrics protocol server; do \
        mkdir -p "crates/${crate}/src"; \
        touch "crates/${crate}/src/lib.rs"; \
    done; \
    printf 'fn main() {}\n' > crates/cli/src/main.rs; \
    printf 'fn main() {}\n' > crates/preview-worker/src/main.rs; \
    printf 'fn main() {}\n' > crates/server/src/main.rs; \
    cargo fetch --locked; \
    cargo build --release --locked --package dsh-connect-server; \
    cargo clean --release \
        -p dsh-connect-adapter \
        -p dsh-connect-app \
        -p dsh-connect-cli \
        -p dsh-connect-domain \
        -p dsh-connect-infrastructure \
        -p dsh-connect-preview-worker \
        -p dsh-connect-process-metrics \
        -p dsh-connect-protocol \
        -p dsh-connect-server

COPY server-rs/crates ./crates
COPY server-rs/migrations ./migrations
# Shared protocol fixtures are included by Rust tests and keep the build
# context complete even though the release binary does not execute them.
COPY protocol/fixtures/v1/server_compat.json /src/protocol/fixtures/v1/server_compat.json
RUN cargo build --release --locked --package dsh-connect-server \
    && mkdir -p /out \
    && cp target/release/dsh-connect-server /out/dsh-connect-server

# --- cache: BuildKit cache mounts for Cargo registry and target/ ---
FROM rust-base AS build-cache
COPY server-rs/Cargo.toml server-rs/Cargo.lock ./
COPY server-rs/crates ./crates
COPY server-rs/migrations ./migrations
COPY protocol/fixtures/v1/server_compat.json /src/protocol/fixtures/v1/server_compat.json
RUN --mount=type=cache,target=/src/server-rs/target \
    --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    cargo build --release --locked --package dsh-connect-server \
    && mkdir -p /out \
    && cp target/release/dsh-connect-server /out/dsh-connect-server

# Selects build-layer or build-cache and prunes the unselected branch.
FROM build-${RUST_BUILD_STAGE} AS build

FROM ${DOCKER_REGISTRY}/alpine:${ALPINE_VERSION} AS runtime
ARG IMAGE_VERSION=0.4.2-dev.1
LABEL org.opencontainers.image.title="DSH Connect Rust Server" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/lxy-app/dsh-connect"

RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S -g 10001 app \
    && adduser -S -D -H -u 10001 -G app app \
    && mkdir -p /app /data/attachments \
    && chown -R app:app /data

# Keep /app as the mount point for the read-only config, but run from the
# app-owned persistent volume so relative attachment_dir values (including
# the default ./dsh-connect-attachments) do not resolve under root-owned /app.
# CMD passes an absolute --config path, so /app/config.toml is unaffected.
WORKDIR /data/attachments
COPY --from=build /out/dsh-connect-server /usr/local/bin/dsh-connect-server
COPY LICENSE NOTICE TRADEMARK.md /usr/local/share/dsh-connect/legal/

# Health-only mode is the safe default in the mounted TOML configuration. API
# access and migrations must be enabled separately; PostgreSQL 18 is the only DB.

EXPOSE 8787
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8787/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-connect-server"]
CMD ["--config", "/app/config.toml"]
