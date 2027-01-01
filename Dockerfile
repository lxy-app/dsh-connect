ARG DOCKER_REGISTRY=docker.m.daocloud.io/library
ARG RUST_VERSION=1.100.1
ARG ALPINE_VERSION=3.22
# Dependency caching strategy: layer (default, CI type=gha / Compose) or cache
# (BuildKit target/registry cache mounts, selected by scripts/docker/build.sh).
ARG RUST_BUILD_STAGE=layer

# Shared Rust base with crates registry mirror configuration.
FROM ${DOCKER_REGISTRY}/rust:${RUST_VERSION}-alpine AS rust-base
WORKDIR /src/server-rs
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

# Pre-compile third-party dependencies for both Server and preview-worker in a
# manifest-only layer. Source-only edits reuse this layer's target/ artifacts and
# only rebuild workspace crates; CI layer caches (type=gha) also export it.
FROM rust-base AS rust-deps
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
    cargo build --release --locked --package dsh-connect-preview-worker; \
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

# Shared Rust source stage on top of pre-compiled dependencies. Both build
# stages below inherit Docker's target platform and this target/ cache layer.
FROM rust-deps AS rust-source
COPY server-rs/crates ./crates
COPY server-rs/migrations ./migrations
COPY protocol/fixtures/v1/server_compat.json /src/protocol/fixtures/v1/server_compat.json

# Keep the Worker target before the Rust Server build so builders also stop here
# without compiling the Server when only the Worker is requested.
FROM rust-source AS preview-worker-build-layer
RUN cargo build --release --locked --package dsh-connect-preview-worker \
    && mkdir -p /out \
    && cp target/release/dsh-connect-preview-worker /out/dsh-connect-preview-worker

FROM rust-source AS server-build-layer
RUN cargo build --release --locked --package dsh-connect-server \
    && mkdir -p /out \
    && cp target/release/dsh-connect-server /out/dsh-connect-server

# --- cache branch: BuildKit target/registry cache mounts (local incremental) ---
FROM rust-base AS rust-cache-source
COPY server-rs/Cargo.toml server-rs/Cargo.lock ./
COPY server-rs/crates ./crates
COPY server-rs/migrations ./migrations
COPY protocol/fixtures/v1/server_compat.json /src/protocol/fixtures/v1/server_compat.json

FROM rust-cache-source AS preview-worker-build-cache
RUN --mount=type=cache,target=/src/server-rs/target \
    --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    cargo build --release --locked --package dsh-connect-preview-worker \
    && mkdir -p /out \
    && cp target/release/dsh-connect-preview-worker /out/dsh-connect-preview-worker

FROM rust-cache-source AS server-build-cache
RUN --mount=type=cache,target=/src/server-rs/target \
    --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    cargo build --release --locked --package dsh-connect-server \
    && mkdir -p /out \
    && cp target/release/dsh-connect-server /out/dsh-connect-server

# Select layer or cache branch; BuildKit skips stages of the unselected branch.
FROM preview-worker-build-${RUST_BUILD_STAGE} AS preview-worker-build

FROM ${DOCKER_REGISTRY}/alpine:${ALPINE_VERSION} AS preview-worker
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/lxy-app/dsh-connect"
ARG APK_REPOSITORY_HOST=mirrors.aliyun.com
RUN if [ -n "$APK_REPOSITORY_HOST" ]; then \
        sed -i "s#dl-cdn.alpinelinux.org#${APK_REPOSITORY_HOST}#g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ca-certificates curl tzdata libreoffice font-noto-cjk ttf-dejavu \
    && addgroup -S -g 10001 app \
    && adduser -S -D -H -u 10001 -G app app
WORKDIR /app
COPY --from=preview-worker-build /out/dsh-connect-preview-worker /usr/local/bin/dsh-connect-preview-worker
COPY LICENSE NOTICE TRADEMARK.md /usr/local/share/dsh-connect/legal/
ENV DSH_CONNECT_PREVIEW_LISTEN_ADDR=0.0.0.0:8788 \
    DSH_CONNECT_PREVIEW_SOFFICE=soffice \
    HOME=/tmp
EXPOSE 8788
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8788/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-connect-preview-worker"]

FROM server-build-${RUST_BUILD_STAGE} AS server-build

# The default image is now the Rust Server. Admin is deployed separately through
# apps/admin/Dockerfile; runtime configuration is the mounted TOML below.
FROM ${DOCKER_REGISTRY}/alpine:${ALPINE_VERSION} AS server-runtime
ARG IMAGE_VERSION=0.4.2-dev.1
LABEL org.opencontainers.image.title="DSH Connect Rust Server" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/lxy-app/dsh-connect"
ARG APK_REPOSITORY_HOST=mirrors.aliyun.com
RUN if [ -n "$APK_REPOSITORY_HOST" ]; then \
        sed -i "s#dl-cdn.alpinelinux.org#${APK_REPOSITORY_HOST}#g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ca-certificates curl tzdata \
    && addgroup -S -g 10001 app \
    && adduser -S -D -H -u 10001 -G app app \
    && mkdir -p /app /data/attachments \
    && chown -R app:app /data
WORKDIR /data/attachments
COPY --from=server-build /out/dsh-connect-server /usr/local/bin/dsh-connect-server
COPY LICENSE NOTICE TRADEMARK.md /usr/local/share/dsh-connect/legal/
EXPOSE 8787
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8787/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-connect-server"]
CMD ["--config", "/app/config.toml"]
