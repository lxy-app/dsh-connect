ARG DOCKER_REGISTRY=docker.m.daocloud.io/library
ARG RUST_VERSION=1.100.1
ARG ALPINE_VERSION=3.22

# Shared Rust source stage. Both build stages below inherit Docker's target platform.
FROM ${DOCKER_REGISTRY}/rust:${RUST_VERSION}-alpine AS rust-source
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
COPY server-rs/Cargo.toml server-rs/Cargo.lock ./
COPY server-rs/crates ./crates
COPY server-rs/migrations ./migrations
COPY protocol/fixtures/v1/server_compat.json /src/protocol/fixtures/v1/server_compat.json

# Keep the Worker target before the Rust Server build so legacy Docker builders
# also stop here without compiling the Server when only the Worker is requested.
FROM rust-source AS preview-worker-build
RUN cargo build --release --locked --package dsh-connect-preview-worker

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
COPY --from=preview-worker-build /src/server-rs/target/release/dsh-connect-preview-worker /usr/local/bin/dsh-connect-preview-worker
COPY LICENSE NOTICE TRADEMARK.md /usr/local/share/dsh-connect/legal/
ENV DSH_CONNECT_PREVIEW_LISTEN_ADDR=0.0.0.0:8788 \
    DSH_CONNECT_PREVIEW_SOFFICE=soffice \
    HOME=/tmp
EXPOSE 8788
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8788/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-connect-preview-worker"]

FROM rust-source AS server-build
RUN cargo build --release --locked --package dsh-connect-server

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
COPY --from=server-build /src/server-rs/target/release/dsh-connect-server /usr/local/bin/dsh-connect-server
COPY LICENSE NOTICE TRADEMARK.md /usr/local/share/dsh-connect/legal/
EXPOSE 8787
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8787/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-connect-server"]
CMD ["--config", "/app/config.toml"]
