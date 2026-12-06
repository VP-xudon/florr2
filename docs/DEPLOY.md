# 部署与更新

> 目标：**代码可以随时 `git pull`，数据库一次初始化后永不被覆盖。**
> 全程零依赖（Node 22.5+ 自带 `node:sqlite`），不需要装任何 npm 包。

## 1. 代码与数据是两套东西

```
<仓库>/                     <- git 管，可随时 reset / pull
  server.js  js/  css/  assets/ ...
  data/                     <- git 不管（.gitignore），运行时自动创建
    online.db               <- 账户库
    online.db-wal / -shm    <- SQLite 旁路文件
    backups/online-*.db     <- 每日备份
```

三条保证：

1. `data/` 在 `.gitignore` 里，`git pull` / `git reset --hard` 不会动它。
2. `server.js` 的静态托管**拒绝** `/data/**`、`*.db`、`*.db-wal`、`*.db-shm`、
   `dev/`、`server/`、`docs/`、`scripts/`、`tools/` 以及任何点开头的路径
   （`.git`、`.env`…）。库里存的是密码哈希与全部 key 哈希，**绝不能被下载**。
3. 库文件权限设为 `0600`（POSIX 上生效）。

如果想把数据彻底放到代码目录之外（推荐生产环境这样做，连误操作都碰不到）：

```bash
export FLORR_DATA_DIR=/var/lib/florr      # 库 = /var/lib/florr/online.db
node server.js 8080
```

## 2. 数据库路径的优先级

| 优先级 | 来源 | 说明 |
|---|---|---|
| 1 | `--db <path>` | 命令行显式指定，最高优先 |
| 2 | `FLORR_DB=<path>` | 环境变量，整库路径 |
| 3 | `FLORR_DATA_DIR=<dir>` | 环境变量，数据目录（库 = `<dir>/online.db`） |
| 4 | `<仓库>/data/online.db` | 默认值 |

- 用 1~3 指定时**不再交互询问**（那是已经配置好的部署，问一句只会卡住进程）。
- 首次运行且没有任何配置时：交互终端会问一次路径（回车用默认）；
  systemd / pm2 / 管道这类非交互环境直接建默认库，不需要任何设置。
- 不支持 `http(s)://` 远程地址 —— SQLite 是本地文件，把口令与整库交给第三方 HTTP 端点既不可控也不可审计。
- 换机器迁移 = 拷 `online.db`（`-wal`/`-shm` 存在的话一起拷，或先停服再拷）。

## 3. 首次启动

```bash
git clone https://github.com/VP-xudon/florr2 && cd florr2
node server.js 8080
```

日志里会打印内置管理员（id=1，`Admin`）的随机密码，并尝试复制到剪贴板：

```
╔═══════════════════════════════════════════════════════╗
║  已创建内置管理员账户（id=1，不可删除）               ║
╚═══════════════════════════════════════════════════════╝
    玩家名 : Admin
    密码   : xxxxxxxxxxxxxxxx
    ✓ 密码已复制到剪贴板
```

**这串密码只显示一次。** 忘了用：

```bash
# 微软登录的凭据放 config.json（不进 git），模板见 config.example.json：
cp config.example.json config.json   # 然后填 ms.clientId / ms.clientSecret / adminIds
node server.js 8090                  # 启动日志会打印读到的配置文件与 Azure 要登记的 Redirect URI
# 账号体系没有密码；换管理员 = 改 config.json 的 adminIds（账户号，改完立刻生效，不用重启）
```

## 4. systemd（推荐）

`/etc/systemd/system/florr2.service`：

```ini
[Unit]
Description=florr2 server
After=network.target

[Service]
Type=simple
User=florr
WorkingDirectory=/srv/florr2
Environment=FLORR_DATA_DIR=/var/lib/florr
Environment=NODE_ENV=production
ExecStart=/usr/bin/node server.js 8080
Restart=always
RestartSec=3
# 数据目录必须可写，其余只读即可
ReadWritePaths=/var/lib/florr

[Install]
WantedBy=multi-user.target
```

```bash
sudo mkdir -p /var/lib/florr && sudo chown florr:florr /var/lib/florr
sudo systemctl daemon-reload && sudo systemctl enable --now florr2
```

服务端默认**每日北京时间 02:30** 用 `VACUUM INTO` 备份一份到 `<库目录>/backups/`，
保留最近 14 份，然后自重启一次（可用 `--no-restart` 关掉，交给 systemd 拉起）。

## 5. 更新代码（不碰数据库）

```bash
./scripts/deploy.sh            # fetch -> reset --hard -> 语法检查 -> systemctl restart
./scripts/deploy.sh --dry-run  # 只看有没有新提交
```

脚本做的事：

1. `git fetch` 比较 `HEAD` 与 `origin/main`，没变化直接退出（不重启）。
2. 有本地改动先导出一份 `.patch` 到仓库外。
3. `git reset --hard` —— **只动被跟踪的文件**，从不 `git clean -x`（那会把 `data/` 清掉）。
4. `node --check` 三个服务端入口 + `dev/check_versions.py`。
5. `systemctl restart` 或 `pm2 restart`。

也可以用 webhook 触发同一个脚本，效果一样。

## 6. 数据一致性模型（为什么"客户端看到的就是库里的"）

```
客户端  ──上行 op──▶  会话（内存，跑物理/AI 用）
                          │ markDirty -> 同一 tick 末尾写穿
                          ▼
                       SQLite（唯一权威）
                          │ profile 请求 / rev 冲突时读回
                          ▼
客户端  ◀──整份回执────  会话（已被库覆盖）
```

- 背包、装备、等级、经验**只有服务端算**：客户端只发 `op`（take/return/add/load/craft），
  服务端算完回传【整份】新背包，客户端整份覆盖本地镜像 —— 不存在"本地加一、服务端减一"。
- 每次改持久状态都**立刻写库**（`rev = rev + 1`），内存里不存在"比库更新"的副本。
- 写库带 `rev` 乐观锁：库里的 `rev` 与会话记的不一致 = 有人（管理端 / 手工 SQL / 另一个进程）
  改过这一行，此时**以库为准**把会话重灌一遍，绝不把内存旧值覆盖回去。
- 管理端改数据：先 `flush` 把在线会话写回库 → 改库 → `sync` 把库灌回会话 → 通知客户端重拉。
- 客户端没有任何持久缓存：`localStorage` 只存一枚身份 key，Cookie 只存界面设置。
  背包数量在收到服务端回执前一律是 0，客户端**不给自己造默认卡**。

## 7. 安全检查清单

| 项 | 现状 |
|---|---|
| 身份 | 浏览器生成 32 字节随机 key，库里只存 `sha256(key)` |
| 密码 | scrypt(N=16384,r=8,p=1) + 每账户随机盐，`timingSafeEqual` 比对，最短 8 位 |
| 会话劫持 | 重连需同时通过「账户一致」+「会话凭证 `rt`」两关 |
| 撞库 | 同名字连续失败 5 次锁 15 分钟；同 IP 连续失败 20 次也锁 |
| 刷号 | 每 IP 每小时最多新建 20 个游客 |
| 消息洪泛 | 每连接令牌桶 120 条/秒（突发 240）；聊天 8 条/10 秒；聊天正文上限 200 字 |
| 改包 | 装备上行必须能对上 `take` 台账；血量上限钳到 1000；移动方向模长钳到 1 |
| 跨站 | API 只收 `application/json` 且校验 `Origin`；WS 握手校验 `Origin` |
| XSS | 聊天正文走 `textContent`；CSP 只允许同源脚本 + Google Fonts |
| 信息泄露 | 静态托管拒绝 `data/`、`server/`、`dev/`、点文件、`*.db*` |

## 8. 恢复备份

```bash
sudo systemctl stop florr2
cp /var/lib/florr/backups/online-20261202-023000.db /var/lib/florr/online.db
rm -f /var/lib/florr/online.db-wal /var/lib/florr/online.db-shm
sudo systemctl start florr2
```

备份是 `VACUUM INTO` 出来的独立文件，不需要 `-wal`/`-shm`。
