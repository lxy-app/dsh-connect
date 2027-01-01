#!/usr/bin/env bash
# Build a Rust Docker image with BuildKit + dependency layer caching.
#
# Uses host `docker buildx` when installed. On macOS Colima setups where buildx is
# installed inside the Colima VM (`colima ssh`) rather than as a macOS CLI plugin,
# automatically delegates to the Colima VM's buildx and loads the image back into
# the same local Docker daemon (`--load`).
#
# Environment inputs:
#   IMAGE       Image tag to build (required)
#   DOCKERFILE  Dockerfile path relative to repo root or absolute (default: server-rs/Dockerfile)
#   TARGET      Optional multi-stage target (e.g. preview-worker)
#   RUST_BUILD_STAGE  Dependency caching branch: cache (default, BuildKit target/registry
#                     cache mounts) or layer (manifest-only pre-build layer).
#                     Extra --build-arg RUST_BUILD_STAGE=... also overrides it.
# Extra CLI arguments are forwarded to the build command (e.g. --no-cache,
# --build-arg CARGO_REGISTRY_MIRROR=).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$script_dir/../.." && pwd)"

image="${IMAGE:-}"
if [[ -z "$image" ]]; then
  printf 'IMAGE is required (e.g. IMAGE=lxyapp/dsh-connect-rs:0.4.2-dev.1)\n' >&2
  exit 1
fi

dockerfile="${DOCKERFILE:-server-rs/Dockerfile}"
case "$dockerfile" in
  /*) ;;
  *) dockerfile="$ROOT/$dockerfile" ;;
esac
if [[ ! -f "$dockerfile" ]]; then
  printf 'Dockerfile not found: %s\n' "$dockerfile" >&2
  exit 1
fi

rust_build_stage="${RUST_BUILD_STAGE:-cache}"
build_args=(buildx build --load --build-arg "RUST_BUILD_STAGE=${rust_build_stage}" -f "$dockerfile" -t "$image")
if [[ -n "${TARGET:-}" ]]; then
  build_args+=(--target "$TARGET")
fi
build_args+=("$@" "$ROOT")

if docker buildx version >/dev/null 2>&1; then
  exec docker "${build_args[@]}"
fi

context_name="$(docker context show 2>/dev/null || true)"
if [[ "$context_name" == colima* ]] && command -v colima >/dev/null 2>&1; then
  if colima ssh -- docker buildx version >/dev/null 2>&1; then
    if ! colima ssh -- test -f "$dockerfile"; then
      printf 'Dockerfile %s is not visible inside the Colima VM mount.\n' "$dockerfile" >&2
      exit 1
    fi
    printf 'Host buildx plugin not found; using buildx inside Colima VM (context: %s).\n' "$context_name" >&2
    printf '%s\n' 'set -euo pipefail' 'cd "$1"' 'shift' 'exec "$@"' \
      | colima ssh -- bash -s -- "$ROOT" docker "${build_args[@]}"
    exit $?
  fi
fi

cat >&2 <<'EOF'
docker buildx is required for this build, but no usable buildx was found.
Install buildx on the host (or inside your Colima VM) and retry:
  macOS Homebrew: brew install docker-buildx
  then link it:   mkdir -p ~/.docker/cli-plugins && ln -sf "$(brew --prefix docker-buildx)/bin/docker-buildx" ~/.docker/cli-plugins/docker-buildx
EOF
exit 1
