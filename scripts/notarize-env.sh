#!/usr/bin/env bash
# macOS 公证凭据注入
#
# electron-builder 需要下列任一组环境变量才会提交公证：
#   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID   （Apple ID + app 专用密码）
#   APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER       （App Store Connect API 密钥）
# 凭据放在仓库之外的 ~/.mysqlstudio-notarize.env，避免误提交。
#
# 用法：scripts/notarize-env.sh <要执行的命令...>
set -euo pipefail

CRED_FILE="${MYSQLSTUDIO_NOTARIZE_ENV:-$HOME/.mysqlstudio-notarize.env}"

if [ -f "${CRED_FILE}" ]; then
  set -a
  # shellcheck disable=SC1090
  . "${CRED_FILE}"
  set +a
fi

has_apple_id=false
has_api_key=false
if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  has_apple_id=true
fi
if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
  has_api_key=true
fi

if $has_apple_id || $has_api_key; then
  echo "-> 已加载公证凭据（来源：${CRED_FILE}）"
else
  echo "-> 未找到公证凭据（${CRED_FILE}），本次构建只签名、不公证"
  echo "   配置方式见 scripts/notarize-env.sh 顶部注释"
fi

exec "$@"
