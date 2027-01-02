ROOT := $(CURDIR)
DSH_CONNECT_RUST_CONFIG ?= $(ROOT)/server-rs/config.toml
CARGO_TARGET_DIR ?= $(ROOT)/server-rs/target
CARGO_TARGET_DIR := $(abspath $(CARGO_TARGET_DIR))
export CARGO_TARGET_DIR
PREVIEW_WORKER_IMAGE ?= lxyapp/dsh-connect-preview-worker:latest
SERVER_WORKSPACE_VERSION := $(shell sed -n '/^\[workspace\.package\]/,/^\[/ s/^version *= *"\([^"]*\)".*/\1/p' server-rs/Cargo.toml | head -n 1)
SERVER_IMAGE ?= lxyapp/dsh-connect-rs:$(SERVER_WORKSPACE_VERSION)
# Website deployment secrets and private paths are loaded from .env below.
WEBSITE_SSH_OPTIONS = -o BatchMode=yes $(if $(WEBSITE_SSH_KEY),-i "$(WEBSITE_SSH_KEY)" -o IdentitiesOnly=yes)
WEBSITE_PACKAGE_TIMESTAMP := $(shell date +%Y%m%d-%H%M%S)
WEBSITE_PACKAGE ?= $(ROOT)/.tmp/dsh-connect-website-$(WEBSITE_PACKAGE_TIMESTAMP).tar.gz
WEBSITE_REMOTE_PACKAGE ?= /tmp/$(notdir $(WEBSITE_PACKAGE))
# bsdtar on macOS emits Apple provenance xattrs; strip them when supported.
WEBSITE_TAR_METADATA_FLAGS := $(shell tar --no-mac-metadata --no-xattrs -cf /dev/null --files-from /dev/null >/dev/null 2>&1 && printf '%s' '--no-mac-metadata --no-xattrs')
export NPM_CONFIG_CACHE ?= $(ROOT)/.tmp/npm-cache

# Load local configuration (.env) and export it to every recipe.
ifneq (,$(wildcard $(ROOT)/.env))
include $(ROOT)/.env
export DSH_CONNECT_URL DSH_CONNECT_TOKEN DSH_CONNECT_STATE_FILE DSH_CONNECT_E2E_DATABASE_URL \
	DSH_CONNECT_PREVIEW_WORKER_URL DSH_CONNECT_PREVIEW_WORKER_TOKEN DSH_CONNECT_PREVIEW_TIMEOUT \
	DSH_CONNECT_MAX_PREVIEW_BYTES DSH_CONNECT_PREVIEW_LISTEN_ADDR DSH_CONNECT_PREVIEW_SOFFICE \
	DSH_CONNECT_PREVIEW_CONCURRENCY
endif

# Do not turn unset optional test settings into exported empty strings. Rust's
# integration tests distinguish an absent URL (skip) from a configured URL.
ifeq ($(strip $(DSH_CONNECT_TEST_DATABASE_URL)),)
unexport DSH_CONNECT_TEST_DATABASE_URL
else
export DSH_CONNECT_TEST_DATABASE_URL
endif
ifeq ($(strip $(DSH_CONNECT_REQUIRE_PG)),)
unexport DSH_CONNECT_REQUIRE_PG
else
export DSH_CONNECT_REQUIRE_PG
endif

.PHONY: help db-up db-down db-reset test test-server test-connector test-e2e \
	test-admin test-admin-e2e test-mobile test-mobile-harmony vet check run-server run-admin run-mobile run-mobile-harmony admin-install \
	admin-build desktop-install run-desktop desktop-build desktop-package desktop-verify-package test-desktop test-desktop-rust test-desktop-smoke test-desktop-real-sshd test-desktop-real-dsh test-desktop-packaged-helpers test-desktop-package-baseline \
	website-deploy website-deploy-check mobile-install mobile-harmony-install mobile-build mobile-harmony-build \
	run-preview-worker build-server build-preview-worker run-server-rs check-server-rs fmt-server-rs vet-server-rs test-server-rs \
	build-cli run-cli package-cli package-cli-host

help:
	@echo "db-up          启动 PostgreSQL 18（docker compose）"
	@echo "db-down        停止数据库，保留数据卷"
	@echo "db-reset       停止数据库并删除数据卷（破坏性）"
	@echo "run-server     按 server-rs/config.toml 启动 Rust Server"
	@echo "run-preview-worker 启动独立 Office 转 PDF Worker（需 LibreOffice）"
	@echo "build-server   构建 Rust Server 镜像（默认 SERVER_IMAGE=lxyapp/dsh-connect-rs:<workspace 版本>，自动复用依赖编译缓存）"
	@echo "build-preview-worker 构建 Rust Office 预览 Worker 镜像"
	@echo "run-server-rs  run-server 的兼容别名"
	@echo "run-admin      启动管理后台开发服务器（Vite）"
	@echo "run-mobile     启动 Expo Metro（需先安装 Development Build）"
	@echo "run-harmony    构建签名 Release HAP 并安装到鸿蒙设备（多设备时设置 HDC_TARGET）"
	@echo "test           Server + Connector 测试"
	@echo "check          Server/Connector 测试与 E2E + Admin 组件测试 + Mobile 检查"
	@echo "check-server-rs Rust workspace 格式、Clippy 与单元测试"
	@echo "build-cli      构建 dsh-connect 管理 CLI（release，仅默认 feature）"
	@echo "run-cli        运行 dsh-connect CLI（参数经 ARGS 传入，如 make run-cli ARGS=\"overview\"）"
	@echo "package-cli    构建可复现 CLI tar.gz 包（默认 host target，含 LICENSE/NOTICE/TRADEMARK.md/CLI.md/SHA256SUMS，并做 smoke 与 sha 校验）"
	@echo "package-cli-host package-cli 的 host 别名；CLI_PACKAGE_DIR 默认 .tmp/cli-package，可用 CLI_TARGET/CLI_PACKAGE_DIR 覆盖"
	@echo "website-deploy 编译 Website，使用 SSH 密钥通过 SCP 部署到 lxy.app"

# ---------- 数据库 ----------

db-up:
	docker-compose up -d --wait postgres
	docker-compose port postgres 5432

db-down:
	docker-compose stop postgres

db-reset:
	@# Never use project-wide down -v here: the Server also owns an attachment volume.
	@volume="$$(docker-compose config --format json postgres | python3 -c 'import json, sys; print(json.load(sys.stdin)["volumes"]["dsh-connect-pgdata"]["name"])')" && \
		docker-compose rm --stop --force postgres && \
		docker volume rm "$$volume"

# ---------- 测试 ----------

test: test-server test-connector

test-server: test-server-rs

fmt-server-rs:
	cd server-rs && cargo fmt --all -- --check

vet-server-rs:
	cd server-rs && cargo clippy --workspace --all-targets --locked -- -D warnings
	cd server-rs && bash scripts/check-pg-only.sh

test-server-rs:
	cd server-rs && cargo build --locked -p dsh-connect-server -p dsh-connect-cli
	cd server-rs && DSH_CONNECT_RUST_SERVER_BINARY="$${DSH_CONNECT_RUST_SERVER_BINARY:-$(CARGO_TARGET_DIR)/debug/dsh-connect-server}" \
		DSH_CONNECT_CLI_BINARY="$${DSH_CONNECT_CLI_BINARY:-$(CARGO_TARGET_DIR)/debug/dsh-connect}" \
		cargo test --workspace --locked

check-server-rs: fmt-server-rs vet-server-rs test-server-rs

test-connector:
	npm --prefix connector/dsh-plugin test

test-e2e:
	cd server-rs && cargo build --locked -p dsh-connect-server
	DSH_CONNECT_E2E_SERVER_BINARY="$(CARGO_TARGET_DIR)/debug/dsh-connect-server" \
		npm --prefix connector/dsh-plugin run test:e2e

test-admin:
	npm --prefix apps/admin run typecheck
	npm --prefix apps/admin test

# Browser tests require installing Chromium from apps/admin first.
test-admin-e2e:
	npm --prefix apps/admin run test:e2e

test-mobile:
	npm --prefix apps/mobile run check
	npm --prefix apps/mobile test

test-mobile-harmony:
	npm --prefix apps/mobile-harmony run check
	npm --prefix apps/mobile-harmony test

vet: vet-server-rs

check: check-server-rs test-connector test-e2e test-admin test-mobile test-mobile-harmony

# ---------- 运行 ----------

run-server:
	cd server-rs && cargo run --locked -p dsh-connect-server -- --config "$(DSH_CONNECT_RUST_CONFIG)"

run-server-rs: run-server

run-preview-worker:
	cd server-rs && cargo run --locked -p dsh-connect-preview-worker

build-cli:
	cd server-rs && cargo build --release --locked -p dsh-connect-cli
	@echo "Built CLI: $(ROOT)/server-rs/target/release/dsh-connect"

run-cli:
	cd server-rs && cargo run --locked -p dsh-connect-cli -- $(ARGS) $(CLI_ARGS)

CLI_TARGET ?=
CLI_PACKAGE_DIR ?= $(ROOT)/.tmp/cli-package
CLI_EXPECTED_VERSION ?=
CLI_SKIP_SMOKE ?= 0

package-cli:
	CLI_TARGET="$(CLI_TARGET)" \
	CLI_PACKAGE_DIR="$(CLI_PACKAGE_DIR)" \
	CLI_EXPECTED_VERSION="$(CLI_EXPECTED_VERSION)" \
	CLI_SKIP_SMOKE="$(CLI_SKIP_SMOKE)" \
	bash scripts/ci/package-cli.sh

package-cli-host: package-cli

build-preview-worker:
	DOCKERFILE=Dockerfile TARGET=preview-worker IMAGE="$(PREVIEW_WORKER_IMAGE)" bash scripts/docker/build.sh $(BUILD_ARGS)

build-server:
	DOCKERFILE=server-rs/Dockerfile IMAGE="$(SERVER_IMAGE)" bash scripts/docker/build.sh $(BUILD_ARGS)

admin-install:
	npm --prefix apps/admin install

run-admin:
	npm --prefix apps/admin run dev

admin-build:
	npm --prefix apps/admin run build

desktop-install:
	npm --prefix apps/desktop ci

run-desktop:
	npm --prefix apps/desktop run dev

desktop-build:
	npm --prefix apps/desktop run build

desktop-package:
	npm --prefix apps/desktop run package:mac

desktop-verify-package:
	npm --prefix apps/desktop run verify:package
	npm --prefix apps/desktop run smoke:package

test-desktop:
	npm --prefix apps/desktop test

test-desktop-rust:
	npm --prefix apps/desktop run test:rust

test-desktop-real-sshd:
	npm --prefix apps/desktop run test:real-sshd

test-desktop-real-dsh:
	npm --prefix apps/desktop run test:real-dsh

test-desktop-packaged-helpers:
	@if [ -z "$$DSHC_PACKAGED_APP_PATH" ]; then \
		if [ -d "$(ROOT)/apps/desktop/release/mac/DSH Connect.app" ]; then \
			DSHC_PACKAGED_APP_PATH="$(ROOT)/apps/desktop/release/mac/DSH Connect.app"; \
		else \
			DSHC_PACKAGED_APP_PATH="$(ROOT)/apps/desktop/release/mac-arm64/DSH Connect.app"; \
		fi; \
	fi; \
	DSHC_PACKAGED_APP_PATH="$$DSHC_PACKAGED_APP_PATH" npm --prefix apps/desktop run test:packaged-helpers

test-desktop-package-baseline:
	npm --prefix apps/desktop run test:package-baseline

test-desktop-smoke:
	npm --prefix apps/desktop run test:smoke

# Package and verify the static site, back up the current site, then upload once.
# BatchMode disables password prompts; WEBSITE_SSH_KEY optionally selects a key.
website-deploy-check:
	@if [ -z "$(strip $(WEBSITE_REMOTE))" ] || [ -z "$(strip $(WEBSITE_REMOTE_DIR))" ] || [ -z "$(strip $(WEBSITE_BACKUP_DIR))" ]; then \
		printf '%s\n' 'Missing website deployment configuration. Set WEBSITE_REMOTE, WEBSITE_REMOTE_DIR and WEBSITE_BACKUP_DIR in .env (see .env.example).'; \
		exit 1; \
	fi

website-deploy: website-deploy-check
	npm --prefix website run build
	mkdir -p "$(dir $(WEBSITE_PACKAGE))"
	cd "$(ROOT)/website/out" && COPYFILE_DISABLE=1 tar $(WEBSITE_TAR_METADATA_FLAGS) -czf "$(WEBSITE_PACKAGE)" --exclude='._*' --exclude='.DS_Store' *
	tar -tzf "$(WEBSITE_PACKAGE)" >/dev/null
	ssh $(WEBSITE_SSH_OPTIONS) "$(WEBSITE_REMOTE)" 'set -eu; mkdir -p "$(WEBSITE_REMOTE_DIR)" "$(WEBSITE_BACKUP_DIR)"; test ! -e "$(WEBSITE_REMOTE_PACKAGE)"; if [ -n "$$(find "$(WEBSITE_REMOTE_DIR)" -mindepth 1 -maxdepth 1 -print -quit)" ]; then backup="$(WEBSITE_BACKUP_DIR)/dsh-connect-$$(date +%Y%m%d-%H%M%S).tar.gz"; test ! -e "$$backup"; tar -czf "$$backup" -C "$(WEBSITE_REMOTE_DIR)" .; printf "Remote backup: %s\n" "$$backup"; fi'
	scp $(WEBSITE_SSH_OPTIONS) "$(WEBSITE_PACKAGE)" "$(WEBSITE_REMOTE):$(WEBSITE_REMOTE_PACKAGE)"
	ssh $(WEBSITE_SSH_OPTIONS) "$(WEBSITE_REMOTE)" 'set -eu; package="$(WEBSITE_REMOTE_PACKAGE)"; trap "rm -f \"$$package\"" EXIT; tar --no-same-owner --no-same-permissions -xzf "$$package" -C "$(WEBSITE_REMOTE_DIR)"; test -f "$(WEBSITE_REMOTE_DIR)/index.html"; test -d "$(WEBSITE_REMOTE_DIR)/_next"; test -f "$(WEBSITE_REMOTE_DIR)/images/icon.png"'
	rm -f "$(WEBSITE_PACKAGE)"

mobile-install:
	npm --prefix apps/mobile install

mobile-harmony-install:
	npm --prefix apps/mobile-harmony ci --legacy-peer-deps

run-mobile:
	npm --prefix apps/mobile start

run-mobile-harmony:
	npm --prefix apps/mobile-harmony start

.PHONY: run-harmony
run-harmony:
	bash apps/mobile-harmony/scripts/run-device.sh

mobile-build:
	npm --prefix apps/mobile run build:bundles

mobile-harmony-build:
	npm --prefix apps/mobile-harmony run build:hap
