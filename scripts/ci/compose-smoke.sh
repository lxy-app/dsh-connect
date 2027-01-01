#!/usr/bin/env bash
# Real Docker Compose smoke test for server-rs + office-preview profile + admin.
#
# Isolation & secret hygiene:
# - Copies docker-compose.server-rs.yml and server-rs/config.example.toml into a
#   fresh mktemp project directory and never reads the repository's .env or
#   server-rs/config.toml.
# - Generates random test-only secrets, writes an isolated .env (0600) and
#   server-rs/config.toml (0444, in traverse-only 0711 dirs so UID 10001 can read
#   the bind-mounted file without exposing other files), and passes explicit
#   --project-directory / --env-file / -p flags to every docker compose call.
# - Never runs `docker compose config` without -q so secrets are never printed.
# - Never uses global `docker system/image/volume/network prune`. Cleanup is
#   scoped to this run's Compose project labels, unique per-run image tags, and
#   the mktemp directory. A pre-existing LibreOffice preview-worker image is
#   reused as-is and left untouched; if built here because absent, it is removed.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PLATFORM="${PLATFORM:-linux/amd64}"
export DOCKER_DEFAULT_PLATFORM="${DOCKER_DEFAULT_PLATFORM:-$PLATFORM}"

POSTGRES_IMAGE="${POSTGRES_IMAGE:-postgres:18-alpine}"
PREVIEW_WORKER_IMAGE="${PREVIEW_WORKER_IMAGE:-lxyapp/dsh-connect-preview-worker:ci}"
# China crates mirrors can reject GitHub-hosted runner egress IPs; default to direct
# crates.io (empty mirror arg) and allow a sparse mirror override for local runs.
CARGO_REGISTRY_MIRROR="${COMPOSE_SMOKE_CARGO_REGISTRY_MIRROR:-}"
HEALTH_TIMEOUT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-150}"
HEALTH_POLL_INTERVAL_SECONDS="${HEALTH_POLL_INTERVAL_SECONDS:-2}"
# Rust server SHUTDOWN_BUDGET is 45s; Compose stop_grace_period is 60s.
SERVER_STOP_BUDGET_SECONDS="${SERVER_STOP_BUDGET_SECONDS:-45}"
REMAINING_STOP_BUDGET_SECONDS="${REMAINING_STOP_BUDGET_SECONDS:-60}"
OWNER_EMAIL="${COMPOSE_SMOKE_OWNER_EMAIL:-ci-compose-owner@example.com}"

RUN_ID="$(python3 -c 'import secrets; print(secrets.token_hex(6))')"
PROJECT_NAME="dsh-compose-ci-${RUN_ID}"
SERVER_IMAGE="lxyapp/dsh-connect-rs:ci-compose-${RUN_ID}"
ADMIN_IMAGE="lxyapp/dsh-connect-admin:ci-compose-${RUN_ID}"

WORK=""
cleanup_preview_image=0

log() {
  printf '%s\n' "$*"
}

fail() {
  printf 'compose-smoke: %s\n' "$*" >&2
  exit 1
}

now_ms() {
  python3 -c 'import time; print(time.monotonic_ns() // 1_000_000)'
}

compose() {
  [[ -n "$WORK" && -d "$WORK" ]] || return 0
  docker compose \
    --project-directory "$WORK" \
    --project-name "$PROJECT_NAME" \
    --env-file "$WORK/.env" \
    -f "$WORK/docker-compose.server-rs.yml" \
    -f "$WORK/docker-compose.ci-override.yml" \
    --profile office-preview \
    "$@"
}

cleanup() {
  status=$?
  trap - EXIT INT TERM

  if [[ -n "$WORK" && -d "$WORK" ]]; then
    if [[ "$status" -ne 0 ]]; then
      echo '--- docker compose ps (compose-smoke failure) ---' >&2
      compose ps >&2 || true
      echo '--- docker compose logs --tail 200 (compose-smoke failure) ---' >&2
      compose logs --no-color --tail 200 >&2 || true
    fi
    compose down --volumes --remove-orphans --timeout 30 >/dev/null 2>&1 || true
  fi

  # Label-scoped safety net for anything Compose did not remove. The project name
  # is random per run, so these labels cannot match another stack's resources.
  local cid net vol
  while IFS= read -r cid; do
    if [[ -n "$cid" ]]; then
      docker rm -f -v "$cid" >/dev/null 2>&1 || true
    fi
  done < <(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" 2>/dev/null || true)
  while IFS= read -r net; do
    if [[ -n "$net" ]]; then
      docker network rm "$net" >/dev/null 2>&1 || true
    fi
  done < <(docker network ls -q --filter "label=com.docker.compose.project=$PROJECT_NAME" 2>/dev/null || true)
  while IFS= read -r vol; do
    if [[ -n "$vol" ]]; then
      docker volume rm "$vol" >/dev/null 2>&1 || true
    fi
  done < <(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT_NAME" 2>/dev/null || true)

  # Remove only image tags created uniquely for this run (plus preview-worker
  # only if this script had to build it because it was absent beforehand).
  docker image rm "$SERVER_IMAGE" >/dev/null 2>&1 || true
  docker image rm "$ADMIN_IMAGE" >/dev/null 2>&1 || true
  if [[ "$cleanup_preview_image" -eq 1 ]]; then
    docker image rm "$PREVIEW_WORKER_IMAGE" >/dev/null 2>&1 || true
  fi

  if [[ -n "$WORK" && -d "$WORK" ]]; then
    case "$WORK" in
      */dsh-compose-smoke.*) rm -rf -- "$WORK" ;;
      *) printf 'compose-smoke: refusing to remove unexpected temp dir %s\n' "$WORK" >&2 ;;
    esac
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Container health and inspect helpers (single-container format strings).
health_status_of() {
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$1"
}

running_of() {
  docker inspect --format '{{.State.Running}}' "$1"
}

http_request() {
  local body_file="$1"
  shift
  curl --silent --show-error --max-time 20 \
    --output "$body_file" --write-out '%{http_code}' "$@"
}

assert_status() {
  local expected="$1" label="$2" actual="$3" body_file="$4"
  if [[ "$actual" != "$expected" ]]; then
    printf 'Expected %s -> HTTP %s, got HTTP %s. Body prefix:\n' "$label" "$expected" "$actual" >&2
    head -c 300 "$body_file" >&2 || true
    printf '\n' >&2
    exit 1
  fi
  printf 'PASS %s -> %s\n' "$label" "$actual"
}

wait_http_ok() {
  local url="$1" body_file="$2" expected_body="$3"
  local deadline_ms status
  deadline_ms=$(( $(now_ms) + 20000 ))
  while true; do
    status="$(http_request "$body_file" "$url" 2>/dev/null || true)"
    if [[ "$status" == "200" ]]; then
      if [[ "$(<"$body_file")" == "$expected_body" ]]; then
        return 0
      fi
      printf 'Unexpected body from %s: %s\n' "$url" "$(<"$body_file")" >&2
      exit 1
    fi
    if [[ "$(now_ms)" -ge "$deadline_ms" ]]; then
      fail "Timed out waiting for HTTP 200 from $url (last status ${status:-none})."
    fi
    sleep 1
  done
}

extract_token() {
  python3 - "$1" <<'PY'
import json
import pathlib
import sys

data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
token = data.get("token")
if not isinstance(token, str) or len(token) < 16:
    raise SystemExit("login response did not contain a valid token")
print(token)
PY
}

assert_owner_me() {
  python3 - "$1" "$OWNER_EMAIL" <<'PY'
import json
import pathlib
import sys

data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
if data.get("email") != sys.argv[2]:
    raise SystemExit(f"unexpected /v1/admin/auth/me email: {data.get('email')!r}")
PY
}

assert_owner_in_users() {
  python3 - "$1" "$OWNER_EMAIL" <<'PY'
import json
import pathlib
import sys

data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
users = data.get("users")
if not isinstance(users, list) or not any(u.get("email") == sys.argv[2] for u in users):
    raise SystemExit("owner email not found in /v1/admin/users response")
PY
}

assert_worker_metrics_json() {
  python3 - "$1" <<'PY'
import json
import sys

data = json.loads(sys.argv[1])
expected = {
    "status", "workerVersion", "sampledAt", "processStartedAt", "uptimeSeconds",
    "cpuUsagePercent", "logicalCpuCount", "memoryRssBytes", "threadCount",
    "sampleWindowMs", "activeJobs", "queuedJobs", "maxConcurrency",
}
if set(data) != expected:
    raise SystemExit(f"unexpected Worker metrics fields: {sorted(data)}")
if data["status"] not in ("ok", "warming_up"):
    raise SystemExit(f"unexpected Worker metrics status: {data['status']}")
if not data["workerVersion"] or data["maxConcurrency"] < 1:
    raise SystemExit("invalid Worker version or concurrency")
if data["logicalCpuCount"] < 1 or data["memoryRssBytes"] < 1:
    raise SystemExit("invalid Worker CPU count or RSS")
if data["activeJobs"] != 0 or data["queuedJobs"] != 0:
    raise SystemExit("idle Compose smoke must not report active/queued jobs")
if data["activeJobs"] > data["maxConcurrency"]:
    raise SystemExit("activeJobs exceeds maxConcurrency")
if data["status"] == "warming_up":
    if data["cpuUsagePercent"] is not None or data["sampleWindowMs"] is not None:
        raise SystemExit("warming_up must keep CPU and sample window null")
elif not isinstance(data["cpuUsagePercent"], (int, float)) or not 0 <= data["cpuUsagePercent"] <= 100:
    raise SystemExit("invalid Worker CPU usage")
PY
}

# Probes Worker /convert from inside the server-rs container over preview-internal.
# busybox wget sends application/x-www-form-urlencoded for --post-data. For a
# valid Office extension ("doc") the Worker's handler order is:
#   1. Bearer auth failure            -> 401
#   2. Unsupported extension          -> 415 preview_unsupported (unreachable for "doc")
#   3. Non-octet-stream Content-Type  -> 415 octet_stream_required (after auth succeeded)
# So 401 for missing/wrong token vs 415 for the real token proves both token
# parity (config.toml vs Worker env) and cross-container network reachability
# without repeating the LibreOffice conversion already covered by worker smoke.
probe_worker_convert_status() {
  local mode="$1"
  local out="$WORK/worker-probe.out" err="$WORK/worker-probe.err"
  : >"$out"
  : >"$err"
  case "$mode" in
    none)
      compose exec -T server-rs sh -c \
        'exec wget -S -T 20 -O /dev/null --post-data=x --header="X-DSH-Preview-Extension: doc" http://preview-worker:8788/convert' \
        >"$out" 2>"$err" || true
      ;;
    wrong)
      compose exec -T -e "WORKER_TOKEN=${PREVIEW_TOKEN}-wrong" server-rs sh -c \
        'exec wget -S -T 20 -O /dev/null --post-data=x --header="Authorization: Bearer ${WORKER_TOKEN}" --header="X-DSH-Preview-Extension: doc" http://preview-worker:8788/convert' \
        >"$out" 2>"$err" || true
      ;;
    token)
      compose exec -T -e "WORKER_TOKEN=$PREVIEW_TOKEN" server-rs sh -c \
        'exec wget -S -T 20 -O /dev/null --post-data=x --header="Authorization: Bearer ${WORKER_TOKEN}" --header="X-DSH-Preview-Extension: doc" http://preview-worker:8788/convert' \
        >"$out" 2>"$err" || true
      ;;
    *)
      fail "unknown worker probe mode: $mode"
      ;;
  esac
  python3 - "$out" "$err" <<'PY'
import pathlib
import re
import sys

text = "\n".join(pathlib.Path(p).read_text(errors="replace") for p in sys.argv[1:])
codes = re.findall(r"HTTP/[0-9.]+\s+(\d{3})", text)
print(codes[-1] if codes else "000")
PY
}

probe_worker_metrics_status() {
  local mode="$1"
  local out="$WORK/worker-metrics-probe.out" err="$WORK/worker-metrics-probe.err"
  : >"$out"
  : >"$err"
  case "$mode" in
    none)
      compose exec -T server-rs sh -c \
        'exec wget -S -T 20 -O /dev/null http://preview-worker:8788/internal/metrics' \
        >"$out" 2>"$err" || true
      ;;
    wrong)
      compose exec -T -e "WORKER_TOKEN=${PREVIEW_TOKEN}-wrong" server-rs sh -c \
        'exec wget -S -T 20 -O /dev/null --header="Authorization: Bearer ${WORKER_TOKEN}" http://preview-worker:8788/internal/metrics' \
        >"$out" 2>"$err" || true
      ;;
    token)
      compose exec -T -e "WORKER_TOKEN=$PREVIEW_TOKEN" server-rs sh -c \
        'exec wget -S -T 20 -O /dev/null --header="Authorization: Bearer ${WORKER_TOKEN}" http://preview-worker:8788/internal/metrics' \
        >"$out" 2>"$err" || true
      ;;
    *)
      fail "unknown Worker metrics probe mode: $mode"
      ;;
  esac
  python3 - "$out" "$err" <<'PY'
import pathlib
import re
import sys

text = "\n".join(pathlib.Path(p).read_text(errors="replace") for p in sys.argv[1:])
codes = re.findall(r"HTTP/[0-9.]+\s+(\d{3})", text)
print(codes[-1] if codes else "000")
PY
}

# ---------- 1. Isolated project workspace from templates (no repo secrets) ----------

WORK="$(mktemp -d "${TMPDIR:-/tmp}/dsh-compose-smoke.XXXXXX")"
# Owner rwx; group/other traverse-only (no directory listing). The bind-mounted
# config.toml below is world-readable inside traverse-only dirs for UID 10001.
chmod 0711 "$WORK"
mkdir -p "$WORK/server-rs"
chmod 0711 "$WORK/server-rs"

cp "$ROOT/docker-compose.server-rs.yml" "$WORK/docker-compose.server-rs.yml"
cp "$ROOT/server-rs/config.example.toml" "$WORK/server-rs/config.example.toml"
chmod 0600 "$WORK/docker-compose.server-rs.yml" "$WORK/server-rs/config.example.toml"

BOOTSTRAP_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
PREVIEW_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
PG_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_hex(24))')"
OWNER_PASSWORD="$(python3 -c 'import secrets; print("CiSmoke" + secrets.token_hex(16))')"

cat > "$WORK/.env" <<EOF
DSH_CONNECT_PREVIEW_WORKER_TOKEN=${PREVIEW_TOKEN}
COMPOSE_SMOKE_PG_PASSWORD=${PG_PASSWORD}
DSH_CONNECT_HTTP_BIND=127.0.0.1
DSH_CONNECT_HTTP_PORT=0
DSH_CONNECT_ADMIN_HTTP_BIND=127.0.0.1
DSH_CONNECT_ADMIN_HTTP_PORT=0
DSH_CONNECT_RUST_UPSTREAM=http://server-rs:8787
EOF
chmod 0600 "$WORK/.env"

# Derive config.toml from config.example.toml by overriding existing top-level
# keys (or appending keys absent from the template) without duplicating TOML keys.
python3 - \
  "$WORK/server-rs/config.example.toml" \
  "$WORK/server-rs/config.toml" \
  "$BOOTSTRAP_TOKEN" \
  "$PG_PASSWORD" \
  "$OWNER_EMAIL" \
  "$OWNER_PASSWORD" \
  "$PREVIEW_TOKEN" <<'PY'
import json
import pathlib
import re
import sys
import tomllib

template_path, out_path, bootstrap_token, pg_password, owner_email, owner_password, preview_token = sys.argv[1:]
updates = {
    "bootstrap_token": bootstrap_token,
    "database_url": f"postgres://dsh:{pg_password}@postgres:5432/dsh_connect_ci?sslmode=disable",
    "listen_addr": "0.0.0.0:8787",
    "server_url": "http://127.0.0.1:8787",
    "api_enabled": True,
    "run_migrations": True,
    "owner_email": owner_email,
    "owner_password": owner_password,
    "owner_name": "CI Compose Smoke Owner",
    "attachments_mode": "readwrite",
    "attachment_dir": "/data/attachments",
    "preview_worker_url": "http://preview-worker:8788",
    "preview_worker_token": preview_token,
    "preview_timeout_ms": 90000,
    "max_preview_bytes": 52428800,
}

def toml_literal(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    # JSON string escaping matches TOML basic strings for our ASCII strings.
    return json.dumps(value)

template_text = pathlib.Path(template_path).read_text(encoding="utf-8")
template_data = tomllib.loads(template_text)
lines = template_text.splitlines()
out_lines = []
seen = set()
for line in lines:
    match = re.match(r"^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$", line)
    if match and match.group(2) in updates and match.group(2) not in seen:
        key = match.group(2)
        out_lines.append(f"{key} = {toml_literal(updates[key])}")
        seen.add(key)
    else:
        out_lines.append(line)

# Insert any keys not present (active) in template before the first table header.
missing_lines = [f"{k} = {toml_literal(v)}" for k, v in updates.items() if k not in seen]
if missing_lines:
    insert_at = next(
        (i for i, line in enumerate(out_lines) if line.lstrip().startswith("[")),
        len(out_lines),
    )
    out_lines[insert_at:insert_at] = missing_lines

rendered = "\n".join(out_lines) + "\n"
parsed = tomllib.loads(rendered)
for key, expected in updates.items():
    if parsed.get(key) != expected:
        raise SystemExit(f"generated config.toml key {key!r} mismatch")
if template_data.get("listen_addr") is None:
    raise SystemExit("template did not contain expected listen_addr key")
pathlib.Path(out_path).write_text(rendered, encoding="utf-8")
PY
# Readable by container UID 10001; host directories above are 0711.
chmod 0444 "$WORK/server-rs/config.toml"

# CI override: unique project-scoped container/image names, build context pointed
# back at the checkout (source is never copied or mutated), and a PostgreSQL 18
# service on the default network with healthcheck. Port numbers come from .env
# (0 = Docker-assigned ephemeral loopback ports) in the base compose file.
python3 - \
  "$WORK/docker-compose.ci-override.yml" \
  "$ROOT" \
  "$POSTGRES_IMAGE" \
  "$SERVER_IMAGE" \
  "$ADMIN_IMAGE" \
  "$PREVIEW_WORKER_IMAGE" \
  "$PROJECT_NAME" \
  "$CARGO_REGISTRY_MIRROR" <<'PY'
import json
import pathlib
import sys

out_path, root, pg_image, server_image, admin_image, preview_image, project, cargo_mirror = sys.argv[1:]
q = json.dumps

yaml_text = f"""services:
  postgres:
    image: {q(pg_image)}
    container_name: {q(project + "-postgres")}
    environment:
      POSTGRES_USER: "dsh"
      POSTGRES_PASSWORD: ${{COMPOSE_SMOKE_PG_PASSWORD}}
      POSTGRES_DB: "dsh_connect_ci"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U dsh -d dsh_connect_ci"]
      interval: 3s
      timeout: 3s
      retries: 40
      start_period: 5s
    networks: [default]
  server-rs:
    image: {q(server_image)}
    container_name: {q(project + "-server-rs")}
    build:
      context: {q(root)}
      dockerfile: "server-rs/Dockerfile"
      args:
        CARGO_REGISTRY_MIRROR: {q(cargo_mirror)}
    depends_on:
      postgres:
        condition: service_healthy
  preview-worker:
    image: {q(preview_image)}
    container_name: {q(project + "-preview-worker")}
    build:
      context: {q(root)}
      dockerfile: "Dockerfile"
      target: "preview-worker"
      args:
        CARGO_REGISTRY_MIRROR: {q(cargo_mirror)}
  admin:
    image: {q(admin_image)}
    container_name: {q(project + "-admin")}
    build:
      context: {q(root)}
      dockerfile: "apps/admin/Dockerfile"
"""
pathlib.Path(out_path).write_text(yaml_text, encoding="utf-8")
PY
chmod 0600 "$WORK/docker-compose.ci-override.yml"

log "Compose smoke project=$PROJECT_NAME isolated_dir=$WORK"

# ---------- 2. Build & up (Compose builds server-rs/Dockerfile + admin Dockerfile) ----------

compose config -q

if docker image inspect "$PREVIEW_WORKER_IMAGE" >/dev/null 2>&1; then
  log "Reusing existing preview-worker image ($PREVIEW_WORKER_IMAGE); skipping LibreOffice image rebuild."
else
  cleanup_preview_image=1
  log "Preview-worker image ($PREVIEW_WORKER_IMAGE) absent locally; building it via Compose."
fi

compose pull postgres
if [[ "$cleanup_preview_image" -eq 1 ]]; then
  compose build server-rs admin preview-worker
else
  compose build server-rs admin
fi
compose up -d

# ---------- 3. Container health & host health endpoints ----------

server_cid="$(compose ps -q server-rs)"
worker_cid="$(compose ps -q preview-worker)"
admin_cid="$(compose ps -q admin)"
[[ -n "$server_cid" ]] || fail "server-rs container ID not found after up"
[[ -n "$worker_cid" ]] || fail "preview-worker container ID not found after up"
[[ -n "$admin_cid" ]] || fail "admin container ID not found after up"

deadline_ms=$(( $(now_ms) + HEALTH_TIMEOUT_SECONDS * 1000 ))
while true; do
  healthy_count=0
  for pair in "server-rs:$server_cid" "preview-worker:$worker_cid" "admin:$admin_cid"; do
    svc="${pair%%:*}"
    cid="${pair#*:}"
    is_running="$(running_of "$cid")"
    if [[ "$is_running" != "true" ]]; then
      docker logs "$cid" >&2 || true
      fail "Container $svc ($cid) exited before becoming healthy."
    fi
    h_status="$(health_status_of "$cid")"
    if [[ "$h_status" == "unhealthy" ]]; then
      docker logs "$cid" >&2 || true
      fail "Container $svc ($cid) became unhealthy."
    fi
    if [[ "$h_status" == "healthy" ]]; then
      healthy_count=$((healthy_count + 1))
    fi
  done
  if [[ "$healthy_count" -eq 3 ]]; then
    break
  fi
  if [[ "$(now_ms)" -ge "$deadline_ms" ]]; then
    compose ps >&2 || true
    fail "Compose services did not become healthy within ${HEALTH_TIMEOUT_SECONDS}s."
  fi
  sleep "$HEALTH_POLL_INTERVAL_SECONDS"
done
log "All three Compose services report Docker health=healthy (server-rs, preview-worker, admin)."

server_port="$(compose port server-rs 8787 | head -n 1 | awk -F: '{print $NF}')"
admin_port="$(compose port admin 8080 | head -n 1 | awk -F: '{print $NF}')"
[[ "$server_port" =~ ^[0-9]+$ ]] || fail "Unexpected server-rs published port: $server_port"
[[ "$admin_port" =~ ^[0-9]+$ ]] || fail "Unexpected admin published port: $admin_port"
SERVER_URL="http://127.0.0.1:${server_port}"
ADMIN_URL="http://127.0.0.1:${admin_port}"

wait_http_ok "$SERVER_URL/healthz" "$WORK/server-health.json" '{"status":"ok"}'
wait_http_ok "$ADMIN_URL/healthz" "$WORK/admin-health.json" '{"status":"ok"}'
log "PASS Server and Admin /healthz over loopback HTTP"

# ---------- 4. Admin static shell, reverse proxy, Server auth & login ----------

status="$(http_request "$WORK/admin-index.html" "$ADMIN_URL/")"
assert_status 200 "Admin GET /" "$status" "$WORK/admin-index.html"
grep -Fq '<div id="root">' "$WORK/admin-index.html" || fail "Admin / did not return the SPA index.html shell"

status="$(http_request "$WORK/admin-deeplink.html" "$ADMIN_URL/login")"
assert_status 200 "Admin GET /login (SPA fallback)" "$status" "$WORK/admin-deeplink.html"
grep -Fq '<div id="root">' "$WORK/admin-deeplink.html" || fail "Admin /login did not fall back to index.html"

status="$(http_request "$WORK/direct-unauth.json" "$SERVER_URL/v1/admin/users")"
assert_status 401 "Direct unauthenticated GET /v1/admin/users" "$status" "$WORK/direct-unauth.json"

status="$(http_request "$WORK/proxy-unauth.json" "$ADMIN_URL/v1/admin/users")"
assert_status 401 "Proxied unauthenticated GET /v1/admin/users via Admin Nginx" "$status" "$WORK/proxy-unauth.json"

python3 - "$WORK/login-bad.json" "$OWNER_EMAIL" <<'PY'
import json
import pathlib
import sys

pathlib.Path(sys.argv[1]).write_text(
    json.dumps({"email": sys.argv[2], "password": "definitely-wrong-password-12345"}),
    encoding="utf-8",
)
PY
status="$(http_request "$WORK/login-bad-resp.json" -X POST -H 'Content-Type: application/json' \
  --data-binary "@$WORK/login-bad.json" "$SERVER_URL/v1/admin/auth/login")"
assert_status 401 "Direct login with wrong password" "$status" "$WORK/login-bad-resp.json"
status="$(http_request "$WORK/proxy-bad-resp.json" -X POST -H 'Content-Type: application/json' \
  --data-binary "@$WORK/login-bad.json" "$ADMIN_URL/v1/admin/auth/login")"
assert_status 401 "Proxied login with wrong password via Admin Nginx" "$status" "$WORK/proxy-bad-resp.json"

python3 - "$WORK/login-ok.json" "$OWNER_EMAIL" "$OWNER_PASSWORD" <<'PY'
import json
import pathlib
import sys

pathlib.Path(sys.argv[1]).write_text(
    json.dumps({"email": sys.argv[2], "password": sys.argv[3]}),
    encoding="utf-8",
)
PY

status="$(http_request "$WORK/login-direct-resp.json" -X POST -H 'Content-Type: application/json' \
  --data-binary "@$WORK/login-ok.json" "$SERVER_URL/v1/admin/auth/login")"
assert_status 200 "Direct Owner login on Rust Server" "$status" "$WORK/login-direct-resp.json"
direct_token="$(extract_token "$WORK/login-direct-resp.json")"

status="$(http_request "$WORK/me-direct.json" -H "Authorization: Bearer $direct_token" \
  "$SERVER_URL/v1/admin/auth/me")"
assert_status 200 "Direct authenticated GET /v1/admin/auth/me" "$status" "$WORK/me-direct.json"
assert_owner_me "$WORK/me-direct.json"

status="$(http_request "$WORK/login-proxy-resp.json" -X POST -H 'Content-Type: application/json' \
  --data-binary "@$WORK/login-ok.json" "$ADMIN_URL/v1/admin/auth/login")"
assert_status 200 "Proxied Owner login via Admin Nginx -> Rust" "$status" "$WORK/login-proxy-resp.json"
proxy_token="$(extract_token "$WORK/login-proxy-resp.json")"

status="$(http_request "$WORK/me-proxy.json" -H "Authorization: Bearer $proxy_token" \
  "$ADMIN_URL/v1/admin/auth/me")"
assert_status 200 "Proxied authenticated GET /v1/admin/auth/me" "$status" "$WORK/me-proxy.json"
assert_owner_me "$WORK/me-proxy.json"

status="$(http_request "$WORK/users-proxy.json" -H "Authorization: Bearer $proxy_token" \
  "$ADMIN_URL/v1/admin/users")"
assert_status 200 "Proxied authenticated GET /v1/admin/users" "$status" "$WORK/users-proxy.json"
assert_owner_in_users "$WORK/users-proxy.json"

status="$(http_request "$WORK/logout-resp.json" -X POST -H "Authorization: Bearer $proxy_token" \
  "$ADMIN_URL/v1/admin/auth/logout")"
assert_status 204 "Proxied POST /v1/admin/auth/logout" "$status" "$WORK/logout-resp.json"

status="$(http_request "$WORK/me-after-logout.json" -H "Authorization: Bearer $proxy_token" \
  "$ADMIN_URL/v1/admin/auth/me")"
assert_status 401 "Revoked token rejected on GET /v1/admin/auth/me" "$status" "$WORK/me-after-logout.json"

# ---------- 5. Worker health, network isolation & token reachability ----------

worker_self_health="$(compose exec -T preview-worker wget -q -O - http://127.0.0.1:8788/healthz)"
[[ "${worker_self_health%$'\n'}" == "ok" ]] || fail "Worker local /healthz returned unexpected body: $worker_self_health"
worker_from_server_health="$(compose exec -T server-rs wget -q -O - http://preview-worker:8788/healthz)"
[[ "${worker_from_server_health%$'\n'}" == "ok" ]] || fail "Worker /healthz via server-rs returned unexpected body: $worker_from_server_health"
log "PASS Worker /healthz from worker container and from server-rs over preview-internal"

# Worker must be attached ONLY to the internal preview-internal network.
worker_networks_json="$(docker inspect --format '{{json .NetworkSettings.Networks}}' "$worker_cid")"
worker_net="$(python3 - "$worker_networks_json" <<'PY'
import json
import sys

networks = json.loads(sys.argv[1] or "{}")
names = sorted(networks.keys())
if len(names) != 1:
    raise SystemExit(f"expected preview-worker on exactly one network, got {names}")
if not names[0].endswith("_preview-internal"):
    raise SystemExit(f"worker network {names[0]!r} is not _preview-internal")
print(names[0])
PY
)" || fail "preview-worker network isolation assertion failed"
net_internal="$(docker network inspect --format '{{.Internal}}' "$worker_net")"
[[ "$net_internal" == "true" ]] || fail "Worker network $worker_net is not internal (Internal=$net_internal)"

probe_code="$(probe_worker_convert_status none)"
[[ "$probe_code" == "401" ]] || fail "Worker /convert without token expected 401, got $probe_code"
probe_code="$(probe_worker_convert_status wrong)"
[[ "$probe_code" == "401" ]] || fail "Worker /convert with wrong token expected 401, got $probe_code"
probe_code="$(probe_worker_convert_status token)"
[[ "$probe_code" == "415" ]] || fail "Worker /convert with matching token expected 415 past auth, got $probe_code"
log "PASS Worker /convert auth parity differential (no/wrong token -> 401, matching token -> 415 past auth)"

probe_code="$(probe_worker_metrics_status none)"
[[ "$probe_code" == "401" ]] || fail "Worker /internal/metrics without token expected 401, got $probe_code"
probe_code="$(probe_worker_metrics_status wrong)"
[[ "$probe_code" == "401" ]] || fail "Worker /internal/metrics with wrong token expected 401, got $probe_code"
probe_code="$(probe_worker_metrics_status token)"
[[ "$probe_code" == "200" ]] || fail "Worker /internal/metrics with matching token expected 200, got $probe_code"
worker_metrics_json="$(compose exec -T -e "WORKER_TOKEN=$PREVIEW_TOKEN" server-rs sh -c \
  'exec wget -q -T 20 -O - --header="Authorization: Bearer ${WORKER_TOKEN}" http://preview-worker:8788/internal/metrics')"
assert_worker_metrics_json "$worker_metrics_json"
log "PASS Worker /internal/metrics auth and real current-process snapshot over preview-internal"

status="$(http_request "$WORK/worker-metrics-direct.json" -H "Authorization: Bearer $direct_token" \
  "$SERVER_URL/v1/admin/preview-worker/metrics")"
assert_status 200 "Direct Owner GET Preview Worker metrics" "$status" "$WORK/worker-metrics-direct.json"
assert_worker_metrics_json "$(<"$WORK/worker-metrics-direct.json")"

status="$(http_request "$WORK/worker-metrics-proxy.json" -H "Authorization: Bearer $direct_token" \
  "$ADMIN_URL/v1/admin/preview-worker/metrics")"
assert_status 200 "Proxied Owner GET Preview Worker metrics via Admin Nginx" "$status" "$WORK/worker-metrics-proxy.json"
assert_worker_metrics_json "$(<"$WORK/worker-metrics-proxy.json")"
log "PASS Preview Worker metrics through direct Server and Admin Nginx proxy"

# ---------- 6. Graceful stop: Server must not be 137 SIGKILLed and stop within budget ----------

server_stop_start_ms="$(now_ms)"
compose stop server-rs
server_stop_end_ms="$(now_ms)"
server_stop_ms=$((server_stop_end_ms - server_stop_start_ms))

server_running_after="$(running_of "$server_cid")"
server_exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$server_cid")"
server_oom="$(docker inspect --format '{{.State.OOMKilled}}' "$server_cid")"

[[ "$server_running_after" == "false" ]] || fail "server-rs still running after docker compose stop"
[[ "$server_exit_code" != "137" ]] || fail "server-rs was killed by SIGKILL (exit code 137)"
[[ "$server_oom" == "false" ]] || fail "server-rs was OOM-killed (OOMKilled=true)"
[[ "$server_exit_code" == "0" ]] || fail "server-rs expected clean exit code 0 after SIGTERM, got $server_exit_code"
if [[ "$server_stop_ms" -ge $(( SERVER_STOP_BUDGET_SECONDS * 1000 )) ]]; then
  fail "server-rs stop took ${server_stop_ms}ms, exceeding ${SERVER_STOP_BUDGET_SECONDS}s budget (Compose stop_grace_period is 60s)"
fi

server_logs="$(docker logs "$server_cid" 2>&1 || true)"
if ! grep -Fq "shutdown signal received; stopping admission" <<<"$server_logs"; then
  printf 'Expected graceful SIGTERM log not found. Tail of server-rs logs:\n' >&2
  tail -n 40 <<<"$server_logs" >&2 || true
  exit 1
fi
printf 'PASS server-rs graceful stop: exit=%s OOMKilled=%s elapsed=%sms (< %ss budget, well inside 60s stop_grace_period)\n' \
  "$server_exit_code" "$server_oom" "$server_stop_ms" "$SERVER_STOP_BUDGET_SECONDS"

worker_stop_start_ms="$(now_ms)"
compose stop preview-worker
worker_stop_ms=$(( $(now_ms) - worker_stop_start_ms ))
worker_running_after="$(running_of "$worker_cid")"
worker_exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$worker_cid")"
[[ "$worker_running_after" == "false" ]] || fail "preview-worker still running after compose stop"
[[ "$worker_exit_code" == "0" ]] || fail "preview-worker expected clean exit 0 after SIGTERM, got $worker_exit_code"
if [[ "$worker_stop_ms" -ge 15000 ]]; then
  fail "preview-worker stop took ${worker_stop_ms}ms, exceeding its 15s stop_grace_period"
fi
printf 'PASS preview-worker graceful stop: exit=%s elapsed=%sms (< 15s budget)\n' \
  "$worker_exit_code" "$worker_stop_ms"

remaining_stop_start_ms="$(now_ms)"
compose stop
remaining_stop_end_ms="$(now_ms)"
remaining_stop_ms=$((remaining_stop_end_ms - remaining_stop_start_ms))
if [[ "$remaining_stop_ms" -ge $(( REMAINING_STOP_BUDGET_SECONDS * 1000 )) ]]; then
  fail "Remaining Compose services stop took ${remaining_stop_ms}ms, exceeding ${REMAINING_STOP_BUDGET_SECONDS}s budget"
fi
log "PASS docker compose stop for remaining services elapsed=${remaining_stop_ms}ms"

compose down --volumes --remove-orphans
remaining_containers="$(compose ps -aq)"
[[ -z "$remaining_containers" ]] || fail "Containers still present after docker compose down: $remaining_containers"
log "PASS docker compose down --volumes --remove-orphans removed all project containers"

log "Compose smoke passed: project=$PROJECT_NAME server_health=healthy admin_proxy=ok worker_health=healthy server_stop_ms=$server_stop_ms"
