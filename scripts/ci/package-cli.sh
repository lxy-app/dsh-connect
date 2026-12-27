#!/usr/bin/env bash
# Build a reproducible host (or explicitly targeted) release package for dsh-connect.
#
# Environment inputs (all optional except where noted):
#   CLI_TARGET             Rust target triple (default: host triple from `rustc -vV`)
#   CLI_PACKAGE_DIR        Output directory (default: <repo>/.tmp/cli-package)
#   CLI_EXPECTED_VERSION   If non-empty, must equal the dsh-connect-cli Cargo package version
#   CLI_SKIP_SMOKE         "1" to skip executing --version/--help (cross-arch builds only); SHA still verified
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$script_dir/../.." && pwd)"

target="${CLI_TARGET:-}"
if [[ -z "$target" ]]; then
  target="$(cd "$ROOT/server-rs" && rustc -vV | sed -n 's/^host: //p')"
fi
if [[ ! "$target" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  printf 'Invalid or empty CLI target triple: %q\n' "$target" >&2
  exit 1
fi

package_dir="${CLI_PACKAGE_DIR:-$ROOT/.tmp/cli-package}"
expected_version="${CLI_EXPECTED_VERSION:-}"
skip_smoke="${CLI_SKIP_SMOKE:-0}"

if [[ "$skip_smoke" != "0" && "$skip_smoke" != "1" ]]; then
  printf 'CLI_SKIP_SMOKE must be 0 or 1, got %q\n' "$skip_smoke" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256_cmd() { sha256sum "$@"; }
elif command -v shasum >/dev/null 2>&1; then
  sha256_cmd() { shasum -a 256 "$@"; }
else
  echo 'Neither sha256sum nor shasum is available.' >&2
  exit 1
fi

for rel_path in LICENSE NOTICE TRADEMARK.md server-rs/CLI.md; do
  if [[ ! -f "$ROOT/$rel_path" ]]; then
    printf 'Required package input is missing: %s\n' "$ROOT/$rel_path" >&2
    exit 1
  fi
done

metadata_json="$(cd "$ROOT/server-rs" && cargo metadata --format-version 1 --locked --no-deps)"
if command -v jq >/dev/null 2>&1; then
  version="$(jq -r '.packages[] | select(.name == "dsh-connect-cli") | .version' <<<"$metadata_json")"
  target_directory="$(jq -r '.target_directory' <<<"$metadata_json")"
elif command -v python3 >/dev/null 2>&1; then
  version="$(python3 -c 'import json, sys; d = json.load(sys.stdin); print(next(p["version"] for p in d["packages"] if p["name"] == "dsh-connect-cli"))' <<<"$metadata_json")"
  target_directory="$(python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])' <<<"$metadata_json")"
else
  echo 'Either jq or python3 is required to read cargo metadata.' >&2
  exit 1
fi

if [[ -z "$version" || -z "$target_directory" ]]; then
  echo 'Could not determine dsh-connect-cli version or cargo target directory.' >&2
  exit 1
fi

if [[ -n "$expected_version" && "$version" != "$expected_version" ]]; then
  printf 'Cargo package dsh-connect-cli version (%s) does not match expected version (%s).\n' "$version" "$expected_version" >&2
  exit 1
fi

printf 'Building dsh-connect-cli %s (default features, --locked) for %s...\n' "$version" "$target"
(cd "$ROOT/server-rs" && cargo build --release --locked -p dsh-connect-cli --target "$target")

binary="$target_directory/$target/release/dsh-connect"
if [[ ! -f "$binary" || ! -x "$binary" ]]; then
  printf 'Expected release binary not found or not executable: %s\n' "$binary" >&2
  exit 1
fi

mkdir -p "$package_dir"
work_dir="$(mktemp -d "$package_dir/.package-cli.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT

pkg_root="dsh-connect-${version}-${target}"
archive_name="${pkg_root}.tar.gz"
stage_dir="$work_dir/$pkg_root"
mkdir -p "$stage_dir"

cp "$binary" "$stage_dir/dsh-connect"
cp "$ROOT/LICENSE" "$stage_dir/LICENSE"
cp "$ROOT/NOTICE" "$stage_dir/NOTICE"
cp "$ROOT/TRADEMARK.md" "$stage_dir/TRADEMARK.md"
cp "$ROOT/server-rs/CLI.md" "$stage_dir/CLI.md"
chmod 0755 "$stage_dir" "$stage_dir/dsh-connect"
chmod 0644 "$stage_dir/LICENSE" "$stage_dir/NOTICE" "$stage_dir/TRADEMARK.md" "$stage_dir/CLI.md"

# SHA256SUMS inside the archive covers every payload file except itself, in sorted order.
(cd "$stage_dir" && sha256_cmd CLI.md LICENSE NOTICE TRADEMARK.md dsh-connect > SHA256SUMS)
chmod 0644 "$stage_dir/SHA256SUMS"
(cd "$stage_dir" && sha256_cmd -c SHA256SUMS)

# Normalize metadata so identical file contents yield a byte-identical archive:
# fixed epoch-0 mtimes (timezone-independent), uid/gid 0, empty uname/gname, ustar
# format, explicit sorted file list, no macOS xattrs/AppleDouble, gzip -n (no header time/name).
TZ=UTC touch -t 197001010000.00 \
  "$stage_dir/CLI.md" \
  "$stage_dir/LICENSE" \
  "$stage_dir/NOTICE" \
  "$stage_dir/SHA256SUMS" \
  "$stage_dir/TRADEMARK.md" \
  "$stage_dir/dsh-connect"
TZ=UTC touch -t 197001010000.00 "$stage_dir"

tar_metadata_flags=""
if tar --no-mac-metadata --no-xattrs -cf /dev/null --files-from /dev/null >/dev/null 2>&1; then
  tar_metadata_flags="--no-mac-metadata --no-xattrs"
fi

(
  cd "$work_dir"
  # shellcheck disable=SC2086 # intentional word splitting of probed flag list (empty or two flags)
  COPYFILE_DISABLE=1 tar --format ustar --no-recursion \
    --uid 0 --gid 0 --uname '' --gname '' $tar_metadata_flags \
    -cf - \
    "$pkg_root" \
    "$pkg_root/CLI.md" \
    "$pkg_root/LICENSE" \
    "$pkg_root/NOTICE" \
    "$pkg_root/SHA256SUMS" \
    "$pkg_root/TRADEMARK.md" \
    "$pkg_root/dsh-connect"
) | gzip -n -9 > "$work_dir/$archive_name"

# Verify the packaged archive itself: extraction, file set, inner SHA256SUMS, and smoke.
verify_dir="$work_dir/verify"
mkdir -p "$verify_dir"
tar -xzf "$work_dir/$archive_name" -C "$verify_dir"
unpacked_dir="$verify_dir/$pkg_root"
for name in CLI.md LICENSE NOTICE SHA256SUMS TRADEMARK.md dsh-connect; do
  if [[ ! -f "$unpacked_dir/$name" ]]; then
    printf 'Archive is missing expected file: %s\n' "$name" >&2
    exit 1
  fi
done
file_count="$(find "$unpacked_dir" -maxdepth 1 -type f | wc -l | tr -d ' ')"
if [[ "$file_count" != "6" ]]; then
  printf 'Archive should contain exactly 6 files, found %s.\n' "$file_count" >&2
  exit 1
fi
(cd "$unpacked_dir" && sha256_cmd -c SHA256SUMS)

if [[ "$skip_smoke" == "1" ]]; then
  echo 'CLI_SKIP_SMOKE=1: skipped executing --version/--help (archive and SHA256SUMS verified).'
  if command -v lipo >/dev/null 2>&1; then
    expected_arch=""
    case "$target" in
      x86_64-*) expected_arch="x86_64" ;;
      aarch64-*) expected_arch="arm64" ;;
    esac
    if [[ -n "$expected_arch" ]]; then
      archs="$(lipo -archs "$unpacked_dir/dsh-connect")"
      case " $archs " in
        *" $expected_arch "*) ;;
        *) printf 'Binary architecture %q does not contain expected %s.\n' "$archs" "$expected_arch" >&2; exit 1 ;;
      esac
      printf 'Binary architecture verified via lipo: %s\n' "$archs"
    fi
  elif command -v file >/dev/null 2>&1; then
    file "$unpacked_dir/dsh-connect"
  fi
else
  smoke_home="$work_dir/smoke-home"
  smoke_tmp="$work_dir/smoke-tmp"
  mkdir -p "$smoke_home" "$smoke_tmp"
  version_output="$(env -i HOME="$smoke_home" TMPDIR="$smoke_tmp" PATH="/usr/bin:/bin" "$unpacked_dir/dsh-connect" --version)"
  help_output="$(env -i HOME="$smoke_home" TMPDIR="$smoke_tmp" PATH="/usr/bin:/bin" "$unpacked_dir/dsh-connect" --help)"
  if [[ "$version_output" != "dsh-connect $version" ]]; then
    printf 'Unexpected --version output: %q (expected "dsh-connect %s")\n' "$version_output" "$version" >&2
    exit 1
  fi
  if [[ "$help_output" != *"dsh-connect"* || -z "$help_output" ]]; then
    echo 'Unexpected --help output (missing CLI name or empty).' >&2
    exit 1
  fi
  printf 'Smoke OK: %s; --help (%s bytes) OK\n' "$version_output" "${#help_output}"
fi

mv -f "$work_dir/$archive_name" "$package_dir/$archive_name"

# Refresh the outer SHA256SUMS covering all target archives currently in package_dir.
(
  cd "$package_dir"
  shopt -s nullglob
  set -- dsh-connect-*.tar.gz
  if [[ $# -eq 0 ]]; then
    echo 'No CLI archives found to write outer SHA256SUMS.' >&2
    exit 1
  fi
  # Filenames have no whitespace, so newline-delimited sort gives deterministic order.
  sorted_names="$(printf '%s\n' "$@" | LC_ALL=C sort)"
  sha256_cmd $sorted_names > SHA256SUMS
  sha256_cmd -c SHA256SUMS
)

printf 'Package written: %s\n' "$package_dir/$archive_name"
printf 'Outer SHA256SUMS: %s\n' "$package_dir/SHA256SUMS"
