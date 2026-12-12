#!/bin/bash
set -eu
cd "$(dirname "$0")"
tool="$PWD/scripts/email-transfer.mjs"
setup_home="${CBG_SETUP_HOME:-$HOME/Library/Application Support/CBG Helper}"

# The credential is keyed by the original checkout's real path. Never guess silently.
if [ -n "${CBG_PROJECT_DIR:-}" ]; then
  cd "$CBG_PROJECT_DIR"
elif [ -f .git ] && command -v git >/dev/null; then
  common=$(git rev-parse --git-common-dir)
  if [ -d "$common/../server/notifications" ]; then
    original=$(cd "$common/.." && pwd -P)
    printf '当前为独立工作树。按回车从原项目导出邮箱设置，输入 n 取消。\n%s\n' "$original"
    read -r reply
    [ -z "$reply" ] || exit 1
    cd "$original"
  fi
fi
printf '邮箱设置来源为 %s\n' "$PWD"
for runtime in "$setup_home/node-current/bin/node" "$HOME/.vite-plus/bin/node" \
  "$(command -v node || true)" /opt/homebrew/bin/node /usr/local/bin/node \
  "$HOME"/.nvm/versions/node/*/bin/node; do
  if [ -x "$runtime" ] && "$runtime" -e 'process.exit(process.features.typescript ? 0 : 1)' 2>/dev/null; then
    exec "$runtime" "$tool" export
  fi
done
echo "未找到能读取 TypeScript 的 Node。请先运行 setup-macos.command 安装兼容版本。" >&2
exit 1
