#!/usr/bin/env bash
# florr2 在线更新：拉代码 -> 语法检查 -> 重启。
#
# 铁律：这个脚本【绝不触碰数据库目录】。
#   · 只做 `git reset --hard <目标提交>`，从不 `git clean`（`-x` 会把 data/ 一起清掉）；
#   · 数据库默认在 <仓库>/data/（已被 .gitignore 排除），也可以放到仓库外：
#       FLORR_DATA_DIR=/var/lib/florr ./scripts/deploy.sh
#
# 用法：
#   ./scripts/deploy.sh              # 拉到 origin/main 并重启
#   ./scripts/deploy.sh --dry-run    # 只看有没有新提交，不动文件、不重启
#
# 环境变量：
#   FLORR_APP_DIR  仓库目录（默认 = 本脚本的上一级）
#   FLORR_BRANCH   分支（默认 main）
#   FLORR_DATA_DIR 数据目录（默认 <仓库>/data，仅用于打印与校验）
#   FLORR_SERVICE  systemd 单元名 / pm2 进程名（默认 florr2）
set -euo pipefail

APP_DIR="${FLORR_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRANCH="${FLORR_BRANCH:-main}"
DATA_DIR="${FLORR_DATA_DIR:-$APP_DIR/data}"
SERVICE="${FLORR_SERVICE:-florr2}"
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

log() { printf '\033[36m[deploy]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[deploy] %s\033[0m\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "缺少 git"
command -v node >/dev/null 2>&1 || die "缺少 node（需要 22.5+，内置 node:sqlite）"
[ -d "$APP_DIR/.git" ] || die "$APP_DIR 不是 git 仓库（请先 git clone）"

case "$DATA_DIR" in
  "$APP_DIR"/*) log "数据目录在仓库内：$DATA_DIR（依赖 .gitignore 的 data/ 规则，reset 不会动它）" ;;
  *)            log "数据目录在仓库外：$DATA_DIR" ;;
esac

log "拉取 origin/$BRANCH …"
git -C "$APP_DIR" fetch --prune origin "$BRANCH"
BEFORE="$(git -C "$APP_DIR" rev-parse HEAD)"
TARGET="$(git -C "$APP_DIR" rev-parse "origin/$BRANCH")"
if [ "$BEFORE" = "$TARGET" ]; then
  log "已是最新（${BEFORE:0:8}），不重启"
  exit 0
fi
log "${BEFORE:0:8} -> ${TARGET:0:8}"

if [ "$DRY" = 1 ]; then
  log "--dry-run：只看差异，到此为止"
  git -C "$APP_DIR" --no-pager diff --stat "$BEFORE" "$TARGET" || true
  exit 0
fi

# 工作区可能有人手改过：先存一份补丁，出问题能捞回来（放在仓库外，避免被下次 reset 清掉）
PATCH="$DATA_DIR/../deploy-backup-$(date +%Y%m%d-%H%M%S).patch"
if ! git -C "$APP_DIR" diff --quiet; then
  mkdir -p "$(dirname "$PATCH")"
  git -C "$APP_DIR" diff > "$PATCH" || true
  log "本地改动已备份：$PATCH"
fi

# 只动被跟踪的文件；未跟踪的 data/ 与备份原样保留
git -C "$APP_DIR" reset --hard "$TARGET"

log "语法检查…"
for f in server.js server/db.js server/api.js; do node --check "$APP_DIR/$f"; done
if command -v python3 >/dev/null 2>&1; then python3 "$APP_DIR/dev/check_versions.py" >/dev/null || log "（版本检查未通过，继续）";
elif command -v python >/dev/null 2>&1; then python "$APP_DIR/dev/check_versions.py" >/dev/null || log "（版本检查未通过，继续）";
fi

log "重启 $SERVICE …"
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q "^${SERVICE}\.service"; then
  sudo systemctl restart "$SERVICE"
  sleep 1
  systemctl is-active --quiet "$SERVICE" || die "$SERVICE 启动失败，请查看 journalctl -u $SERVICE -n 50"
elif command -v pm2 >/dev/null 2>&1 && pm2 describe "$SERVICE" >/dev/null 2>&1; then
  pm2 restart "$SERVICE" --update-env
else
  die "找不到 systemd 单元 ${SERVICE}.service，也没有同名 pm2 进程；请手动重启 node server.js"
fi

log "完成（${TARGET:0:8}）"
