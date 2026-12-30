#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

find_app() {
  # 1. If invoked from inside ZLoft.app/Contents/Resources/...
  cur="$SCRIPT_DIR"
  while [ "$cur" != "/" ] && [ -n "$cur" ]; do
    case "$cur" in
      *.app)
        if [ -x "$cur/Contents/MacOS/zloft" ]; then
          printf '%s\n' "$cur"
          return 0
        fi
        ;;
    esac
    cur="$(dirname -- "$cur")"
  done

  # 2. Prefer installed Applications copy over a mounted DMG copy so we uninstall the installed app
  for cand in \
    "/Applications/ZLoft.app" \
    "$HOME/Applications/ZLoft.app" \
    "$SCRIPT_DIR/ZLoft.app"
  do
    if [ -x "$cand/Contents/MacOS/zloft" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

echo "=========================================="
echo "  ZLoft macOS 干净卸载程序"
echo "=========================================="
echo ""

if ! APP_PATH="$(find_app)"; then
  echo "未在 /Applications、~/Applications 或当前目录找到 ZLoft.app。"
  echo "如果 ZLoft.app 放在其他目录，可在终端直接执行："
  echo '  "/路径/到/ZLoft.app/Contents/MacOS/zloft" --uninstall --dry-run'
  exit 1
fi

BIN="$APP_PATH/Contents/MacOS/zloft"
REMOVE_APP_FLAG="--remove-app"
case "$APP_PATH" in
  /Volumes/*)
    # Running from mounted DMG when no installed copy was found: clean configs/caches without touching read-only DMG.
    REMOVE_APP_FLAG=""
    ;;
esac

echo "定位到 ZLoft：$APP_PATH"
echo ""
"$BIN" --uninstall --dry-run $REMOVE_APP_FLAG
echo ""

printf "确认卸载 ZLoft（清理应用缓存、AI 助手 MCP/Hook/技能；绝不删除本地笔记库）？[y/N] "
read -r confirm
case "$confirm" in
  y|Y|yes|YES) ;;
  *)
    echo "已取消卸载，未做任何修改。"
    exit 0
    ;;
esac

PURGE_FLAG=""
if [ -d "$HOME/.zloft" ]; then
  printf "检测到 ~/.zloft 服务器中心，是否一并彻底删除服务器清单、加密密码簿、钥匙串密钥与 .bak 备份？[y/N] "
  read -r purge
  case "$purge" in
    y|Y|yes|YES)
      PURGE_FLAG="--purge-data"
      ;;
  esac
fi

echo ""
echo "正在关闭运行中的 ZLoft（如有）并执行卸载..."
if command -v osascript >/dev/null 2>&1; then
  osascript -e 'tell application id "com.zloft.desktop" to quit' >/dev/null 2>&1 || true
  sleep 1
fi
# shellcheck disable=SC2086
"$BIN" --uninstall --yes $PURGE_FLAG $REMOVE_APP_FLAG
echo ""
echo "卸载流程已结束。"
