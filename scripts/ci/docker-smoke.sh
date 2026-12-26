#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${IMAGE:-dsh-connect-ci:local}"
PLATFORM="${PLATFORM:-linux/amd64}"
POSTGRES_IMAGE="${POSTGRES_IMAGE:-postgres:18-alpine}"
CONTAINER="dsh-connect-smoke-$$"
DB_CONTAINER="${CONTAINER}-db"
NETWORK="${CONTAINER}-net"
CONFIG_VOLUME="${CONTAINER}-config"
CONFIG_INIT="${CONTAINER}-config-init"
WORK="$(mktemp -d "/tmp/dsh-connect-rust-smoke.XXXXXX")"

cleanup() {
  status=$?
  trap - EXIT
  if [[ "$status" -ne 0 ]] && docker inspect "$CONTAINER" >/dev/null 2>&1; then
    docker logs "$CONTAINER" >&2 || true
  fi
  docker rm --force --volumes "$CONTAINER" "$DB_CONTAINER" "$CONFIG_INIT" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  docker volume rm "$CONFIG_VOLUME" >/dev/null 2>&1 || true
  rm -f "$WORK/config.toml"
  rmdir "$WORK" 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT

if [[ "${DSH_CONNECT_SMOKE_BUILD:-1}" == "1" ]]; then
  docker buildx build \
    --platform "$PLATFORM" \
    --load \
    --tag "$IMAGE" \
    "$ROOT"
fi

cat > "$WORK/config.toml" <<EOF
bootstrap_token = "ci-smoke-token-not-for-production"
database_url = "postgres://dsh:dsh@${DB_CONTAINER}:5432/postgres?sslmode=disable"
listen_addr = "0.0.0.0:8787"
server_url = "http://127.0.0.1:8787"
api_enabled = true
run_migrations = true
owner_email = "ci-smoke-owner@example.com"
owner_password = "ci-smoke-owner-password-not-for-production"
owner_name = "CI Smoke Owner"
attachments_mode = "readwrite"
attachment_dir = "/data/attachments"
EOF
chmod 0644 "$WORK/config.toml"

# docker cp streams through the Docker API, so this also works when the daemon
# cannot bind-mount host paths (for example a remote daemon or macOS VM).
docker create \
  --name "$CONFIG_INIT" \
  --volume "$CONFIG_VOLUME:/config" \
  --entrypoint /bin/true \
  "$IMAGE" >/dev/null
docker cp "$WORK/config.toml" "$CONFIG_INIT:/config/config.toml"
docker rm "$CONFIG_INIT" >/dev/null

docker network create "$NETWORK" >/dev/null
docker run --detach \
  --name "$DB_CONTAINER" \
  --platform "$PLATFORM" \
  --network "$NETWORK" \
  --env POSTGRES_USER=dsh \
  --env POSTGRES_PASSWORD=dsh \
  --env POSTGRES_DB=postgres \
  "$POSTGRES_IMAGE" >/dev/null

ready=0
for _ in $(seq 1 60); do
  if docker exec "$DB_CONTAINER" pg_isready -h 127.0.0.1 -p 5432 -U dsh -d postgres >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$DB_CONTAINER")" != "true" ]]; then
    echo 'Smoke-test PostgreSQL exited before becoming ready.' >&2
    exit 1
  fi
  sleep 1
done
if [[ "$ready" -ne 1 ]]; then
  echo 'Smoke-test PostgreSQL did not become ready within 60 seconds.' >&2
  exit 1
fi

docker run --detach \
  --name "$CONTAINER" \
  --platform "$PLATFORM" \
  --network "$NETWORK" \
  --publish 127.0.0.1::8787 \
  --mount type=volume,src="$CONFIG_VOLUME",dst=/app,readonly \
  --mount type=volume,destination=/data/attachments \
  "$IMAGE" >/dev/null

endpoint="$(docker port "$CONTAINER" 8787/tcp | awk -F: 'NR == 1 { print $NF }')"
if [[ -z "$endpoint" ]]; then
  echo 'Could not determine the published smoke-test port.' >&2
  exit 1
fi
base_url="http://127.0.0.1:${endpoint}"

ready=0
for _ in $(seq 1 60); do
  if curl --fail --silent --output /dev/null "$base_url/healthz"; then
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$CONTAINER")"
    if [[ "$health" == "healthy" ]]; then
      ready=1
      break
    fi
    if [[ "$health" == "unhealthy" ]]; then
      echo 'Smoke-test container became unhealthy.' >&2
      exit 1
    fi
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$CONTAINER")" != "true" ]]; then
    echo 'Smoke-test container exited before becoming ready.' >&2
    exit 1
  fi
  sleep 1
done
if [[ "$ready" -ne 1 ]]; then
  echo 'Smoke-test container did not become healthy within 60 seconds.' >&2
  exit 1
fi

health_body="$(curl --fail --silent --show-error "$base_url/healthz")"
if [[ "$health_body" != '{"status":"ok"}' ]]; then
  printf 'Unexpected Rust health response: %s\n' "$health_body" >&2
  exit 1
fi

expect_status() {
  local expected="$1"
  local path="$2"
  local actual
  actual="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' "$base_url$path")"
  if [[ "$actual" != "$expected" ]]; then
    printf 'GET %s returned %s; expected %s.\n' "$path" "$actual" "$expected" >&2
    exit 1
  fi
  printf 'GET %s -> %s\n' "$path" "$actual"
}

# The Rust API is running with migrations, but no SPA is embedded in the image.
expect_status 404 /
expect_status 401 /v1/admin/users

login_status="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --request POST \
  --header 'Content-Type: application/json' \
  --data '{"email":"ci-smoke-owner@example.com","password":"ci-smoke-owner-password-not-for-production"}' \
  "$base_url/v1/admin/auth/login")"
if [[ "$login_status" != "200" ]]; then
  printf 'Admin Owner login returned %s; expected 200.\n' "$login_status" >&2
  exit 1
fi
printf 'POST /v1/admin/auth/login -> 200\n'

user="$(docker inspect --format '{{.Config.User}}' "$CONTAINER")"
if [[ "$user" != "app" ]]; then
  printf 'Container user is %q; expected app.\n' "$user" >&2
  exit 1
fi

docker exec --user app "$CONTAINER" test -w /data/attachments
docker exec --user app "$CONTAINER" test ! -e /data/sqlite
docker run --rm --platform "$PLATFORM" --entrypoint /bin/sh "$IMAGE" -c \
  'test ! -e /app/.env && test ! -d /app/node_modules && test ! -d /src && test ! -e /usr/local/bin/go'

printf 'Rust Server Docker smoke passed: image=%s platform=%s health=%s user=%s\n' \
  "$IMAGE" "$PLATFORM" "$health" "$user"
