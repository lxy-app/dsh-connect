# Go and Admin build stages run natively. On ARM hosts pass
# --build-arg BUILDPLATFORM=linux/arm64 together with --platform linux/amd64.
# The Rust Worker build and runtime stages both inherit Docker's target platform.
ARG BUILDPLATFORM=linux/amd64

# Build the React admin without carrying Node.js into the runtime image.
FROM --platform=${BUILDPLATFORM} docker.m.daocloud.io/library/node:24-alpine AS admin-build
WORKDIR /src/admin
COPY apps/admin/package.json apps/admin/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/admin/ ./
RUN npm run build

# Build a static Go Server binary so the final image needs no Go toolchain.
FROM --platform=${BUILDPLATFORM} docker.m.daocloud.io/library/golang:1.26-alpine AS server-build
ENV GOPROXY=https://goproxy.cn,direct
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
ARG TARGETARCH=amd64
RUN CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" \
    -o /out/dsh-connect-server ./cmd/server

# Build the isolated Worker as a lightweight Rust crate without the Server's
# database stack. Copy all workspace sources so Cargo can resolve every member.
FROM docker.m.daocloud.io/library/rust:1.100.1-alpine AS preview-worker-build
WORKDIR /src/server-rs
RUN mkdir -p "${CARGO_HOME:-/usr/local/cargo}" \
    && printf '%s\n' \
        '[source.crates-io]' \
        'replace-with = "aliyun"' \
        '' \
        '[source.aliyun]' \
        'registry = "sparse+https://mirrors.aliyun.com/crates.io-index/"' \
        > "${CARGO_HOME:-/usr/local/cargo}/config.toml"
COPY server-rs/Cargo.toml server-rs/Cargo.lock ./
COPY server-rs/crates ./crates
RUN cargo build --release --locked --package dsh-connect-preview-worker

# Office conversion is isolated from the API image. This target is deployed only
# when application-internal Office preview is enabled.
FROM docker.m.daocloud.io/library/alpine:3.22 AS preview-worker
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/lxy-app/dsh-connect"
ARG APK_REPOSITORY_HOST=
RUN if [ -n "$APK_REPOSITORY_HOST" ]; then \
        sed -i "s#dl-cdn.alpinelinux.org#${APK_REPOSITORY_HOST}#g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ca-certificates tzdata libreoffice font-noto-cjk ttf-dejavu \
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

FROM docker.m.daocloud.io/library/alpine:3.22 AS server-runtime
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/lxy-app/dsh-connect"
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S -g 10001 app \
    && adduser -S -D -H -u 10001 -G app app \
    && mkdir -p /data/attachments /data/sqlite \
    && chown -R app:app /data
WORKDIR /app
COPY --from=server-build /out/dsh-connect-server /usr/local/bin/dsh-connect-server
COPY --from=admin-build /src/admin/dist/ ./admin/
COPY LICENSE NOTICE TRADEMARK.md /usr/local/share/dsh-connect/legal/

ENV DSH_CONNECT_LISTEN_ADDR=0.0.0.0:8787 \
    DSH_CONNECT_ADMIN_DIR=/app/admin \
    DSH_CONNECT_ATTACHMENT_DIR=/data/attachments
EXPOSE 8787
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8787/ || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-connect-server"]
