ARG DOCKER_HUB_MIRROR=docker.m.daocloud.io
ARG NODE_VERSION=24-alpine
ARG NGINX_VERSION=1.29-alpine

FROM ${DOCKER_HUB_MIRROR}/library/node:${NODE_VERSION} AS build
WORKDIR /src/admin
COPY apps/admin/package.json apps/admin/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/admin/ ./
RUN npm run build

# The unprivileged Nginx image listens on 8080 and processes templates through
# its standard entrypoint. No backend credentials are needed in this image.
FROM ${DOCKER_HUB_MIRROR}/nginxinc/nginx-unprivileged:${NGINX_VERSION} AS runtime
ARG IMAGE_VERSION=0.4.0-dev
LABEL org.opencontainers.image.title="DSH Connect Web Admin" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/lxy-app/dsh-connect"

ENV DSH_CONNECT_RUST_UPSTREAM=http://server-rs:8787
COPY apps/admin/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/admin/dist/ /usr/share/nginx/html/
COPY LICENSE NOTICE TRADEMARK.md /usr/share/nginx/html/legal/
USER root
RUN chmod 0644 /etc/nginx/templates/default.conf.template
USER 101

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
