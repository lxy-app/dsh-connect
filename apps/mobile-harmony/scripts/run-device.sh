#!/bin/bash
# 一键生成签名 Release HAP 并安装到已连接的鸿蒙设备。
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
HAP="$ROOT/harmony/entry/build/default/outputs/default/entry-default-signed.hap"

if [ -z "${EXPO_HARMONY_SIGNING_CONFIG_FILE:-}" ] || [ ! -f "$EXPO_HARMONY_SIGNING_CONFIG_FILE" ]; then
  echo "请先设置 EXPO_HARMONY_SIGNING_CONFIG_FILE 为本地签名 JSON 文件路径。" >&2
  exit 1
fi
if ! command -v hdc >/dev/null 2>&1; then
  echo "未找到 hdc，请安装 DevEco Studio 并将 hdc 加入 PATH。" >&2
  exit 1
fi

targets=$(hdc list targets)
device_count=$(printf '%s\n' "$targets" | awk 'NF && $1 != "[Empty]" && $1 != "Empty" {n++} END {print n+0}')
if [ "$device_count" -eq 0 ]; then
  echo "未发现鸿蒙设备，请连接设备、开启开发者模式后重试。" >&2
  exit 1
fi
if [ -n "${HDC_TARGET:-}" ]; then
  if ! printf '%s\n' "$targets" | awk -v target="$HDC_TARGET" '$1 == target {found=1} END {exit !found}'; then
    echo "HDC_TARGET 不在 hdc list targets 的设备列表中。" >&2
    exit 1
  fi
elif [ "$device_count" -ne 1 ]; then
  echo "检测到多个鸿蒙设备，请通过 HDC_TARGET=<设备标识> 指定目标（可用 hdc list targets 查看）。" >&2
  exit 1
fi

cd "$ROOT"
# 每次重新生成原生工程，以免复用无签名或其他变体的配置。
if ! npm run setup:native -- release; then
  echo "Release 原生工程生成失败，未执行设备安装。" >&2
  exit 1
fi
# 避免把上一次构建遗留的签名包误当作本次产物安装。
rm -f -- "$HAP"
if ! npm run build:hap -- release; then
  echo "Release HAP 构建失败，未执行设备安装。" >&2
  exit 1
fi
if [ ! -f "$HAP" ]; then
  echo "构建未生成签名 HAP：$HAP；请检查 DevEco 签名配置。" >&2
  exit 1
fi

if [ -n "${HDC_TARGET:-}" ]; then
  hdc -t "$HDC_TARGET" install -r "$HAP"
else
  hdc install -r "$HAP"
fi
