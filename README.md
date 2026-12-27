# Flocn.cn

浏览器里跑的花瓣对战小游戏（florr.io 的非官方复刻），自带**零依赖联机服务端**与**账户数据库**。  
纯前端客户端 + 一个 Node 进程，没有构建步骤、没有 npm 依赖、没有打包产物 —— 克隆下来就能开服。

---

## 1. 这个项目是什么

| 部分    | 说明                                                                          |
| ----- | --------------------------------------------------------------------------- |
| 客户端   | `HTML + CSS + 原生 JS + Canvas 2D + DOM 覆盖层`，入口 `index.html`，通过 `?v=N` 控制脚本缓存 |
| 服务端   | 根目录 `server.js`：静态托管 + 手写 RFC6455 WebSocket + 用 `vm` 复用前端模拟模块跑权威世界          |
| 账户与存档 | `node:sqlite`（Node 内置）单文件数据库，设备身份只存 `sha256(key)`，第三方登录关系与游戏存档独立保存 |
| 素材    | 地图 `.tmj`、语言包 `.txt`、卡面 `.svg` 都在运行时直接读取，不生成中间产物                            |

几个刻意保持的设计：

- **同一套模拟代码两端复用**：`js/sim/*`、`js/net/server.js` 在浏览器和 Node 里是同一份，  
  所以联机时客户端做预测、服务端做权威结算，行为不会分叉。
- **数据库是唯一权威**：背包 / 装备 / 等级只在服务端算，改完立刻写库（带 `rev` 乐观锁），  
  客户端只渲染服务端回执，没有任何持久缓存。
- **零依赖**：不需要 `npm install`，没有 `package.json`，只要有 Node 就能跑。

---

## 2. 本地跑起来（两分钟）

**要求：Node 22.5 或更高**（用到内置的 `node:sqlite`）。

```bash
git clone https://github.com/VP-xudon/florr2.git
cd florr2
node server.js 8080
```

看到 `[server] 服务已启动： http://localhost:8080/` 后打开浏览器访问该地址。  
首次启动会预生成整张地图（几秒到十几秒），Loading 结束后点 **Ready** 才真正入服。

只想看画面、不要联机也可以：

```bash
python -m http.server 8000     # 纯静态：连不上 WebSocket 时客户端自动回退到本地模拟
```

> 必须通过 HTTP 打开，不能直接双击 `index.html`：地图与素材是用 `fetch()` 加载的。

常用参数：

```bash
node server.js --port 9000 --host 0.0.0.0   # 端口 / 监听地址
node server.js --db /var/lib/florr/online.db # 指定数据库文件
node server.js --no-restart                 # 每日备份后不自重启（交给进程管理器）
```

---

## 3. 开服指南（第一次部署）

### 3.1 准备

- 一台能跑 Node 22.5+ 的机器（Linux 推荐，Windows 也能跑）。
- 一个端口（默认 `8080`）。对外提供服务时建议前面挂一层 Nginx/Caddy 做 HTTPS。
- 一个**数据目录**，建议放在代码目录之外（例如 `/var/lib/florr`）：  
  这样连误操作 `rm -rf` 都碰不到存档。

### 3.2 拿代码

```bash
git clone https://github.com/VP-xudon/florr2.git /srv/florr2
cd /srv/florr2
```

### 3.3 首次启动与管理员授权

```bash
export FLORR_DATA_DIR=/var/lib/florr     # 库 = /var/lib/florr/online.db
node server.js 8080
```

首次启动会自动建库、建表，**不会创建内置管理员或默认授权任何账户**。账号体系没有密码（游客 + 绑定第三方账号）；管理员必须由部署者在 `config.json` 的 `adminIds` 中明确指定：

```json
{
  "ms": { "clientId": "...", "clientSecret": "...", "publicUrl": "https://你的域名" },
  "adminIds": ["id:1234"]
}
```

- `id:1234` 是数据库内部账户 ID；数字展示 UID 用 `uid:1234`，游客展示 UID 可写 `g42`。裸数字为兼容旧配置按内部 ID 解释，遇到 ID/UID 歧义会拒绝授权。
- 判定是**现判 + 热读**：改完 `config.json` 后下一次请求就生效，不用重启；从名单里移除也立刻撤权。
- 不看第三方邮箱、subject 或玩家名，只按配置指定的账户身份授权。

把自己的账户身份加入 `adminIds` 后，左上角红色齿轮 → 账户窗口 →「数据库」即可管理玩家。
详见 [`docs/ADMIN_GUIDE.md`](docs/ADMIN_GUIDE.md)。

### 3.4 常驻运行（systemd）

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
ReadWritePaths=/var/lib/florr

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd -r -s /usr/sbin/nologin florr
sudo mkdir -p /var/lib/florr && sudo chown florr:florr /var/lib/florr
sudo chown -R florr:florr /srv/florr2
sudo systemctl daemon-reload && sudo systemctl enable --now florr2
sudo journalctl -u florr2 -f        # 看日志
```

用 pm2 也一样：`pm2 start server.js --name florr2 -- 8080`（检测到 pm2 会自动关闭自重启）。

### 3.5 反向代理（可选）

```nginx
server {
    listen 443 ssl http2;
    server_name flocn.cn;
    # ssl_certificate ... 略

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;      # WebSocket 必须
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300s;                     # 别让长连接被 60s 掐断
    }
}
```

> 服务端会校验 WebSocket 握手的 `Origin` 与 `Host` 同源。走代理时务必把 `Host` 原样透传，  
> 否则会被判成跨站而拒绝连接。

### 3.6 开服检查清单

- [ ] `curl -I http://127.0.0.1:8080/` 返回 200，且带 `Content-Security-Policy`
- [ ] `curl -I http://127.0.0.1:8080/data/online.db` 返回 403（库不可被下载）
- [ ] 浏览器能进准备页，点 Ready 后能移动、能打怪
- [ ] 已在 `config.json` 的 `adminIds` 授权自己的账户，账户窗口出现「数据库」标签
- [ ] `data/`（或 `FLORR_DATA_DIR`）目录属主是运行用户，重启后数据还在

---

## 4. 更新代码：绝不影响数据库

**结论先说：`git pull` 永远不会覆盖存档。** 三条保证：

1. `data/` 在 `.gitignore` 里 —— `git pull` / `git reset --hard` 只动被跟踪的文件，不碰它。
2. 静态托管**拒绝** `/data/**`、`*.db`、`*.db-wal`、`*.db-shm`、`dev/`、`server/`、`docs/`、  
   任何点开头的路径（`.git`、`.env`…）—— 库不可能被 HTTP 下载。
3. 更新脚本只做 `git reset --hard`，**从不 `git clean`**（`-c`/`-x` 会连 `data/` 一起删掉）。

### 用脚本（推荐）

```bash
cd /srv/florr2
./scripts/deploy.sh              # fetch -> 比对 -> reset --hard -> 语法检查 -> 重启服务
./scripts/deploy.sh --dry-run    # 只看有没有新提交，不动任何东西
```

脚本会先 `git fetch` 比较 `HEAD` 与远端；没有新提交直接退出（不重启）。有本地改动会先导出  
一份 `.patch` 到仓库外再重置，出问题还能捡回来。

### 手动更新（三步）

```bash
cd /srv/florr2
git fetch origin && git reset --hard origin/main
sudo systemctl restart florr2
```

**禁止**：`git clean -xdf`、`git checkout -- .` 之后再 `rm -rf data`、把 `data/` 加进版本库。  
这些都会让存档消失。

### 更新后浏览器还是旧的？

脚本与样式引用都带 `?v=N`。改了 `js/` 或 `css/` 就要把对应文件的版本号 +1，  
否则老访客的浏览器会继续用缓存。`python dev/check_versions.py` 会静态检查引用与版本号一致性。

---

## 5. 维护数据库

### 5.1 它在哪

| 优先级 | 来源                     | 说明                               |
| --- | ---------------------- | -------------------------------- |
| 1   | `--db <path>`          | 命令行显式指定                          |
| 2   | `FLORR_DB=<path>`      | 环境变量，整库路径                        |
| 3   | `FLORR_DATA_DIR=<dir>` | 环境变量，数据目录（库 = `<dir>/online.db`） |
| 4   | `<仓库>/data/online.db`  | 默认值                              |

用 1~3 指定时**不再交互询问**。首次运行且完全没配置时，交互终端会问一次路径；  
systemd / pm2 / 管道这类非交互环境直接建默认库。

一个数据目录里会有：

```
online.db              账户库
online.db-wal / -shm   SQLite 旁路文件（运行时正常存在，别手动删）
backups/online-*.db    每日备份
```

### 5.2 自动备份

服务端默认**每天北京时间 02:30** 用 `VACUUM INTO` 生成一份一致快照到 `<数据目录>/backups/`，  
保留最近 14 份，然后自重启一次（`--no-restart` 可关闭自重启）。

- `--backup-at 04:00` 改时间，`--backup-keep 30` 改保留份数。
- `VACUUM INTO` 出来的文件是独立完整的库，不需要 `-wal`/`-shm` 一起拷。

### 5.3 手动备份 / 恢复

```bash
# 备份（服务运行中也能做，不会拷到写了一半的页）
node -e "const {AccountStore}=require('./server/db');const s=new AccountStore(process.env.DB||'data/online.db').open({});console.log(s.backup('data/backups',14).file);s.close()"

# 恢复
sudo systemctl stop florr2
cp /var/lib/florr/backups/online-20261202-023000.db /var/lib/florr/online.db
rm -f /var/lib/florr/online.db-wal /var/lib/florr/online.db-shm
sudo systemctl start florr2
```

### 5.4 查看与排障

```bash
# 账户总览（游客 / 正式 / key 数）
sqlite3 /var/lib/florr/online.db "select kind,count(*) from accounts group by kind;"

# 查看最近创建的账户（正式操作请先备份；不要按显示名推断身份）
sqlite3 /var/lib/florr/online.db "select id,name,uid,kind,level,is_admin,last_seen from accounts order by id desc limit 20;"

# 查询某个内部账户 ID 绑定的设备 key 数量（把 1234 替换为目标 id）
sqlite3 /var/lib/florr/online.db "select count(*) from auth_keys where account_id=1234;"
```

`last_seen` / `created_at` 是 **Unix 秒**。`data` 列是 JSON 存档（装备、背包、图鉴）。

### 5.5 日常维护动作

| 想做什么          | 怎么做                                              |
| ------------- | ------------------------------------------------ |
| 改等级 / 背包 / 权限 | 用管理面板（会自动处理在线会话与 `rev`），别手写 SQL                  |
| 授权或撤销管理员 | 部署者修改 `config.json` 的 `adminIds`；管理面板不提供提权入口 |
| 删掉刷出来的游客      | 管理面板删除；或按 `last_seen` 批量清（先备份）                   |
| 清空某人背包        | 管理面板「清空」（不可撤销）                                   |
| 迁移到新机器        | 停服 → 拷 `online.db` → 新机器启动（`-wal`/`-shm` 存在就一起拷） |

> 手工改库时务必**先停服**。服务端在内存里跑着在线会话，改库后它会按 `rev` 冲突用库覆盖内存  
> （这是设计如此），但离线玩家的行你改了就改了 —— 没有二次校验。

---

## 6. 维护服务器

### 6.1 日志与状态

```bash
sudo journalctl -u florr2 -n 200 --no-pager     # systemd
pm2 logs florr2                                  # pm2
```

启动日志里能确认：数据库路径、游客/正式账户数、世界加载、`服务已启动`。  
运行期的 `[db]` 行会记录注册、登录失败、管理员改库、`rev` 冲突等关键事件。

### 6.2 重启与停止

```bash
sudo systemctl restart florr2     # 会断开所有在线玩家（客户端会自动退回准备页）
sudo systemctl stop florr2
```

重启前建议确认备份已生成；`SIGTERM` 会让进程把脏会话写回库再退出。

### 6.3 资源与容量

- 单个 Node 进程，内存随在线人数与实体数增长（几十人通常几百 MB 量级）。
- 库是单文件 SQLite（WAL 模式），日常读写很轻；账户规模上万也够用。
- 备份目录会占空间，按 `--backup-keep` 控制份数。

### 6.4 常见故障

| 现象                 | 原因                    | 处理                                                |
| ------------------ | --------------------- | ------------------------------------------------- |
| 启动报需要 Node 22.5+   | Node 太老               | 升级 Node                                           |
| `EADDRINUSE`       | 端口被占                  | 换端口或杀掉旧进程                                         |
| 页面能开但一直 Connecting | WebSocket 被代理挡住       | 检查 `Upgrade`/`Connection` 头与 `proxy_read_timeout` |
| 进服即掉线              | `Origin` 与 `Host` 不同源 | 代理透传 `Host`，或直接用同源地址访问                            |
| 重启后账户全没了           | 数据目录换了 / 用了相对路径       | 固定 `FLORR_DATA_DIR`；确认库文件还在                       |
| 库文件变成 0 字节         | 磁盘满 / 拷贝了运行中的 `-wal`  | 用备份恢复；别在服务运行时拷库                                   |
| 玩家背包和后台不一致         | 有人手工改了库               | 让玩家重进一次；以后用管理面板改                                  |

---

## 7. 维护项目（改代码）

### 7.1 目录速览

```
index.html            唯一页面（脚本按固定顺序同步加载）
css/style.css         全部样式
js/                   客户端：game / ui / sim / render / net ...
server.js             联机服务端（静态托管 + WebSocket + vm 跑模拟）
server/db.js          账户库（node:sqlite）
server/api.js         /api/* 接口
assets/               地图、语言包、卡面、图标（运行时直接读）
dev/                  开发期测试与静态检查（不属于运行代码）
docs/                 部署 / 管理员手册 / 踩坑记录
scripts/              素材抓取、注册表生成、deploy.sh
```

`AGENTS.md` 里写着架构约定与硬性规则，动手前先看一遍。

### 7.2 改完必须做的

```bash
node --check server.js                 # 服务端入口
python dev/check_versions.py           # 引用 / 重名 / i18n / 版本号 / 跨文件契约
```

- 改了 `js/**` 或 `css/**`：把 `index.html` 里对应文件的 `?v=N` +1。
- 新增界面文案：中英文都要加（`assets/static/i18n/<code>/*.txt` 是官方包，  
  项目自建文案统一写进 `js/i18n-extra.js`）。
- 改 `js/sim/*` 或 `js/net/server.js`：**两端会同时变**（Node 用 `vm` 加载同一份代码），  
  先想清楚对权威模拟的影响。

### 7.3 测试脚本

```bash
node dev/_test_offline.js        # 静态托管回归
node dev/_test_accounts.js       # 账户 API + 持久化 + 重启保留
node dev/_test_persist.js        # 装备 / 背包 / 等级跨会话
node dev/_test_security.js       # 静态黑名单、会话凭证、改包、限流
node dev/_test_account_ui.js     # 无头 Chrome 端到端（登录、权限、管理弹窗）
```

这些脚本会自己起服务端、用临时数据库，跑完不留垃圾（`dev/_test/` 已被 `.gitignore` 排除）。

---

## 8. 文档

| 文件                                           | 内容                                 |
| -------------------------------------------- | ---------------------------------- |
| [`docs/DEPLOY.md`](docs/DEPLOY.md)           | 部署细节：库路径优先级、systemd、更新脚本、备份恢复、安全清单 |
| [`docs/ADMIN_GUIDE.md`](docs/ADMIN_GUIDE.md) | 管理员手册：管理面板、账户与背包编辑、指令全表、调试工具       |
| [`AGENTS.md`](AGENTS.md)                     | 架构与硬性约定（改代码前必读）                    |
| [`docs/PITFALLS.md`](docs/PITFALLS.md)       | 踩坑记录                               |
| [`SOURCES.md`](SOURCES.md)                   | 素材来源与许可                            |

---

## 9. 许可

本项目是非官方复刻，与原作 florr.io 的开发者无关联。  
美术素材的来源与授权见 [`SOURCES.md`](SOURCES.md)；未单独声明时，代码按仓库所有者公布的条款使用。
