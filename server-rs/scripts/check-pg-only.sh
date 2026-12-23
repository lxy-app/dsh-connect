#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

dependencies="$(cargo tree --workspace --target all -e all --prefix none)"
for forbidden in sqlx-mysql sqlx-sqlite libsqlite3-sys; do
  if [[ "$dependencies" == *"$forbidden"* ]]; then
    printf 'Forbidden non-PostgreSQL dependency found: %s\n' "$forbidden" >&2
    exit 1
  fi
done
printf 'Rust dependency tree: PostgreSQL only.\n'
