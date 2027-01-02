# florr2 项目说明

> 面向后续开发者与 AI 的项目上下文。结构与约定变化时同步更新本文件。

> ## 第一条铁律（最严苛，永远有效）：不准动引擎本体
>
> 除非是在**做新功能**，否则不要修改共享引擎。共享引擎 =
> `js/sim/physics.js`、`js/sim/exit.js`、`js/sim/mob-shape.js`、`js/sim/constants.js`、
> `js/net/server.js` 的系统步骤（`sysXxx`）与统一结算入口（`_dmg` / `_hitMob` / `_pairHit` /
> `physicsPush` / `_combatTick`）、`js/ai.js` 的管线与 `_util`、`js/sim/mob.js` 的生命周期。
>
> 遇到“某个实体 / 花瓣 / 召唤物不听话”，做法永远是 **接入同一个体系**：
> 在数据表与能力字段里声明差异（`PETAL_TRAITS` / `MOB_TRAITS`），复用同一个函数、
> 同一套判定、同一个时机；**绝不新写**第二套碰撞、第二套伤害、第二套 AI、第二套移动，
> 也不在调用方加特判分支——那就是屎山。宁可改数据、改调用点，也不改引擎的行为口径；
> 已经写歪的分支要当场合并回引擎，不留双轨。

> ## 第二条铁律：一切走已有通道
>
> **实体、物理、以及任何新功能，都必须尽可能走已有通道，并做好与已有行为的兼容；
> 实在走不通才允许自己写一套体系，且必须写清楚为什么走不通。**
>
> 判断标准只有一句话：**同一件事在代码里是不是只有一条路**。落到具体场景：
>
> - **实体的一生只有一条通道**：出生走 `EntityFX.spawn` 的入场、离场走 `EntityFX.despawn`
>   的退场（`EntityFX.done` 播完才回收），插值走 `_netLerp` / `interp.js`，
>   位置更新走 `moveEntity`，碰撞走 `physicsPush` / `entityHitMob`，伤害走 `_dmg`。
>   **绝不允许**某处 `mob.dead = true` 或 `petals = []` 直接把人/花瓣从数组里抹掉 ——
>   那就是"看起来瞬间消失、没有退场动画"的唯一来源（`continue`、进服、换图、掉线都踩过）。
> - **生成与回收必须对称**：凡是新建实体的地方，都要能被同一条回收路径处理（`netId`、
>   `EntityFX` 注册、快照可见性）。新增实体忘了 `netId` 就永远进不了快照（客户端看不见），
>   忘了 `_ensureShape` 就首帧没有碰撞箱。
> - **状态迁移走事件**：换图 / 复活 / 掉线重连 / 管理端改数据，一律走既有的
>   `warp` / `respawn` / `slotsAuth` / `invSync` 事件，让客户端按同一条路径重建；
>   不要为"这一种情况"单独发一个新事件、写一段新重建逻辑。
> - **新功能优先复用数据表 + 能力字段**（`PETAL_TRAITS` / `MOB_TRAITS` / 注册项），
>   让引擎按声明分派；只有"这个能力在现有体系里根本无处安放"时，才新增引擎步骤，
>   并在同一次提交里把旧的特判分支合并进去。
>
> 自查清单（提交前逐条过一遍）：
> 1. 我有没有直接 `dead = true` / `splice` 掉一个本该播退场动画的实体？
> 2. 我新建的实体有没有 `netId`、有没有进 `EntityFX`、客户端能不能收到？
> 3. 我是不是在某个调用方加了"如果它是 XXX 就走另一套"的分支？
> 4. 我改的状态，客户端是靠既有事件重建的，还是又新造了一条同步路径？

## 1. 项目定位
- **florr.io 的浏览器端复刻（非官方）**，当前只有 **Garden** 一张图。
- 主客户端纯前端：`HTML + CSS + 原生 JS + Canvas 2D + DOM 覆盖层`。
- 联机由根目录 `server.js` 提供：零依赖 Node（`http` + 手写 RFC6455 WebSocket + `vm` 复用前端模拟模块），
  既托管静态文件又跑权威世界；不联机时用任意静态服务器即可。
- 没有构建步骤、npm 依赖、package.json、测试与 lint；改完在浏览器中手动验证。
- 入口为根目录 `index.html`，**必须通过本地 HTTP 服务器打开**：地图与 tileset 由 `fetch()` 加载。
- 仓库：`https://github.com/VP-xudon/florr2`，默认分支 `main`。
- 代码注释、提交说明、文档以中文为主；界面文本走 i18n（默认 `en_US`，内置 `zh_CN`）。
- 素材来源与许可见 `SOURCES.md`。
- 【硬规则：美术只用纯色】整个游戏**禁止任何渐变**（`linear-gradient` / `radial-gradient` /
  `createLinearGradient` / `createRadialGradient`），一律纯色填充。
  血条/进度条用「纯色填充 + 深底 `#2b2b33` + 圆角」；血量颜色走 `hpBarColor(ratio)`（连续纯色）。
  需要"层次感"就用两层纯色叠加或描边，不要用渐变。
- 【硬规则：时间单位只有 tick】`TICK_HZ = 25`（`js/sim/constants.js`），`TICK_DT = 1/25`。
  **tick 与服务端 step 强绑定**：`LocalServer.step()` 跑一次 = 1 tick；战斗结算 / 快照 /
  生物 AI / 状态时长 / 冷却全部按 tick 计数。
  · 任何"多久一次 / 持续多久 / 冷却多长"的数值一律写【整数 tick】，常量名 `*_TICKS`
    （例：3 秒一圈 = `PETAL_SELF_TURN_TICKS = 75`；0.5s = 13 ticks；5s = 125 ticks）。
  · 只有参与物理积分（`dt` 是秒）的那一刻才 `* TICK_DT` 换算，且必须就地注明。
  · 新增计时器请直接数 tick（每 step `+1`），不要再累加 `dt`。
  · `SNAP_HZ` / `SNAP_DT` = 【下行快照】的节奏：`SNAP_HZ = TICK_HZ / SNAP_EVERY_TICKS`（默认 2 -> 12.5Hz）。模拟仍是 tick，快照只是每 N 个 tick 发一份；不要再单独发明第二套时间单位。
  · 唯一例外：`NET_LOST_MS` / `NET_FORCE_MS` / `NET_GIVEUP_MS` 是【墙钟】超时
    （判断"多久没收到网络包"），必须用毫秒 —— 它们不在模拟时间轴上。
- 【硬规则：不预处理素材】运行时**直接读原始格式**，禁止再生成任何中间 `.json` / `.js`：  · 地图 = `assets/static/maps/garden.tmj`（`loadGardenData` 在浏览器/服务端各自解析，
    瓦片层 gzip/zlib 解压在运行时做）；**没有** `garden.json` / `garden.js`。
  · 语言包 = `assets/static/i18n/<code>/*.txt` 原文件（`js/i18n-load.js` 同步 XHR 解析，
    服务端 `loadI18nPack()` 读盘解析）；**没有** `en_US.js` / `zh_CN.js`。
  · 碰撞箱 `.crb` 是**手写/工具生成的独立数据**（不是素材的替代品），仍由
    `tools/gen_mob_crb.py` 从 SVG 矢量提取，属于"从原素材算出来的一次性数据"，允许保留。
  · 一旦发现某个"预处理产物"和原文件不一致（地图坏掉、译文陈旧），正确做法是
    **修读取路径**，不是重新生成那个产物。
- 【硬规则：全局快捷键先问 `isTypingTarget(e.target)`】`js/util.js` 里的这个判定是所有
  键盘热键（WASD / C / Z / R / M / 1~0 / 空格 / Enter / F3）的第一道闸。少了它，
  输入框里按这些键会被 `preventDefault()` 吃掉，表现为"某些字母打不出来"。
- 【硬规则：窗口互斥只写在一处】`UI.setWindow(name, v)` 打开窗口时自动关掉其它窗口；
  各 `toggleXxx` 只调 `setWindow(x, !isWindowOpen(x))`。新增窗口 = 登记进
  `UI._windowTable()` + DOM 加一个 `.window` 节点，不要再手写互斥列表。

## 2. 运行与调试

```powershell
node server.js 8090
# 打开 http://localhost:8090/   联机；Loading 后准备页点 Ready 才入服

python -m http.server 8000
# 打开 http://localhost:8000/   纯静态；连不上服务端时自动回退 LocalNet 本地模拟
```

- `server.js` 端口参数：`node server.js 8090`、`--port 8090` / `-p 8090`，默认 `8080`；
  `--host` 默认 `0.0.0.0`。`/ws` 是联机 WebSocket 端点，其余路径按 MIME 静态托管，`?v=N` 原样透传。
- 启动先预生成整张花园（约 10s），日志出现 `服务已启动` 后再打开页面。

- **账户数据库**：首次 `node server.js` 会问数据库路径（支持相对 / 绝对 / `files://`；
  明确拒绝 `http(s)://`），自动建库建表；不创建内置管理员，也不默认授予管理员权限。管理员唯一来源是 `config.json` 的 `adminIds`。
  参数：`--db <path>`、`--config <path>`、`--ms-client-id` / `--ms-client-secret` / `--ms-tenant`、
  `--gh-client-id` / `--gh-client-secret`、`--cp-client-id` / `--cp-client-secret`、
  `--oauth-dev`、`--public-url`、`--trust-proxy`、
  `--backup-at 02:30`、`--backup-keep 14`、`--no-restart`。**账号体系没有密码**（官方口径：绑定第三方账号），
  `--admin-pass` / `--reset-admin-pass` 已废弃（传了只打一条提示）。
  **凭据放 `config.json`（`server/config.js` 读，已在 `.gitignore` 里）**，代码里不写死任何 secret；
  优先级：命令行 > 环境变量 `FLORR_*` > `config.json` > 空（空 = 该 provider 不启用）。模板见 `config.example.json`。
  **三个 provider 的回调地址都必须在各自后台登记死**，且与本服务拼出来的 `redirect_uri` 逐字节一致：
  `<站点根>/api/ms/callback`、`<站点根>/api/auth/callback/github`、`<站点根>/api/auth/callback/cpoauth`
  （站点根取 `config.json` 里该 provider 的 `publicUrl`，没配才退回按 Host 头拼 —— 反代后面经常是错的）。
  `publicUrl` 必须是带协议的完整根地址（线上 `https://域名`）；漏写协议时 `server/oauth.js` 的
  `normBaseUrl()` 会兜底补全（本机地址补 `http://`，其余补 `https://`），但 `redirect_uri` 要逐字节
  对齐后台登记值，正写法还是自己写全。
  `python dev/_test_cpoauth.js` 可离线+联网核验 CP 的端点、PKCE 长度与参数拼装。
  每天北京时间 02:30 `VACUUM INTO` 备份后自重启
  （进程管理器下自动关闭自重启）。数据文件与备份在 `data/`（`.gitignore` 已排除）。
  纯静态托管（`python -m http.server`）没有账户体系：不出账户按钮，视为有管理员权限的测试游客。
- **换身份不刷新页面**：账号变化（绑定 / 解绑 / 改名 / 被踢）后调 `Game.returnToStartScreen()` 退回准备页，
  重新 Connecting → Ready 用新身份入服（`AccountUI._backToStart`）。权限与调试模式由
  `Game.applyAccountRuntime()` 当场重算（启动与换身份共用这一处）。

- URL 参数：`?hp=N`（同时设置当前与最大血量，非法值忽略）、`?touch=1`（桌面强制显示触控层）。
- 热键：`F3` 调试屏幕、`C` 合成窗口（调试屏幕打开时改为切碰撞箱）、
  `X` 天赋、`Z` 背包、`M` 小地图档位、`R` 主副槽整排互换、`1~0` 换列。
- 设置窗口分 Game / Controls / Graphics / Credits，存 Cookie `florr_settings`：
  语言（重启生效）、键盘移动、调试模式、`showMobHpBar`（显示生物血量条，含顶部 Boss 血条）、
  `showFeedback`（显示反馈数值，伤害/回血飘字）。后四项当场生效，两个图像开关默认开启。
- 控制台：`window.__game` 是 `Game` 实例，`window.__queryParams` 是解析后的参数，
  `window.__debug` 是调试开关；`Game.stepFrames(n, dt)` 可按固定步长推进世界。

```powershell
python dev/check_versions.py   # 引用、重名、i18n、版本号、跨文件契约
```

### 地图（2026-12-27 同步官方新版格式）

- 本地 `assets/static/tiles/` 已同步为官方当前版本：13 个 tsj（`tileset` + `garden / ant_hell / arena / desert / factory / jungle / ocean / pyramid / sewers / hel / shipwreck / worm`）与 905 张 SVG；`assets/static/maps/` 为官方新版地图（多瓦片库、图层里带大量装饰对象），`ant_hill.tmj` 更名为官方拼写 `ant_hell.tmj`，新增 `shipwreck.tmj`；`spring.tmj` 保留为用户自定义的旧格式单瓦片库地图。
- `js/map.js`：`loadGardenData` 同时解析 `objectgroup` 里的 gid 瓦片对象（官方新地图的花 / 叶 / 草丛 / 石头等装饰）成 `data.renderStack`（与瓦片层按 tmj 原顺序交错，瓦片层仍进 `data.layers` 供碰撞/小地图用），装饰贴图也进 `data.assets`；`drawGardenTiles` 按 **Tiled 瓦片对象语义**绘制装饰：`(x,y)` 是左下角锚点、`rotation` 绕锚点顺时针、`width/height` 为缩放尺寸、gid 翻转位（H/V/D）同序变换；视口外按外接圆半径剔除。碰撞/小地图忽略装饰层。
- 慢速瓦片前缀扩展为 `foliage / seaweed / vine / root / tumbleweed`（官方新密道贴图材质）。
- 生成区支持官方扩展属性：`max_rarity`（稀有度上限）与 `force_rarity`（强制稀有度序号），在 `js/net/spawn.js` 的 `_rollSpawnRarity` 里应用。
- spring 的传送门按用户本地配置保留/移植：garden 的 `to_jungle` 原位改为 `to_spring`（→spring@to_garden）、jungle 的 `to_garden` 原位改为 `to_spring`（→spring@to_jungle）、ocean/desert 追加 `to_spring` 门；其余官方新门（含 ocean→shipwreck）保留。
- `spring.tmj` 生成区：4 张地图（garden/ocean/desert/jungle）里已实装的 12 个物种等权（权重 1）随机生成：`ladybug bee bumble_bee spider centipede hornet ant_soldier ant_worker ant_baby ant_hole rock dandelion`；`difficulty=2`、`max_rarity=rare`、`density=1.4`（环境幸运 -0.6 后约 65% common / 26% unusual / 9% rare）。
- **Savana 主题材质（热带草原，2026-12-31 新增；只做材质，不带地图）**：`tools/gen_savana_theme.py` 生成全套纯色 SVG + `assets/static/tiles/savana.tsj`（默认只生成材质；示例地图/传送门/i18n 需显式 `--with-map`，当前未使用）。
  - 地面 `savana_c_0..4.svg`（5 个无缝变体，`covers_everything`）：与官方 `garden` 草地同路数——平涂枯黄底 `#d8b45c` + 同色系轻微明暗的扁平图案，不叠阴影/草丝；图案为圆形与莱诺三角形棋盘格交替、大小四种组合轮换。
  - 墙体 `savana_wall_{c,l,tl,tri}_0.svg`：棕红色凹凸石头墙（砖块砌缝纹理），corner wangset 四件套（`wangid` 同官方 `scliff`），带碰撞多边形；墙体材质名 `savana_wall`，在地图编辑器里自动归为 wall（¼ 格表编辑）。
  - 装饰 19 种（`savana_*`，均为 256×256 透明底单张装饰）：12 种地面（枯叶 / 落叶堆 / 枯叶骨架 / 金合欢羽叶簇 / 枯草色块 / 单花骨朵 / 倒伏拖痕 / 火焰百合 / 芦荟莲座 / 刺枝 / 白花丛 / 猴面包掌状叶；**全部俯视视角、无茎无根**）+ 7 种墙体（裂纹 / 分叉裂纹 / 宽裂隙 / 崩口碎屑 / 地衣 / 塌落碎石 / 墙根枯草）。
- **Gobi 主题材质（戈壁，2027-01-01 新增；只做材质，不带地图）**：`tools/gen_gobi_theme.py`（与 savana 生成器同构，复用其画笔/墙布局函数）生成 `assets/static/tiles/gobi.tsj` + 28 张 SVG。
  - 地面 `gobi_c_0..4.svg`（5 变体，`covers_everything`）：官方 `desert` 沙地图案整体改色（浅米黄 → 棕红 `#b26b4f` 系），图案原样保留。
  - 墙体 `gobi_wall_{c,l,tl,tri}_0.svg`：灰色风化岩石墙（**自绘**：整面连续岩体 + scliff 同族菱形麻点/风化斑/细裂纹纹理，无砖块砌缝；凹凸边缘同 savana 墙体系，带碰撞多边形）；材质名 `gobi_wall`，wangset 色 `Gobi Rock #8e8b85`。
  - 装饰 19 种（`gobi_*`，全部俯视）：12 种地面（落叶堆 / 枯叶 / 枯叶骨架 / 梭梭羽叶簇 / 碎石色块 / 花骨朵 / 风蚀沙纹痕 / 戈壁花 / 肉质莲座 / 刺枝 / 白花丛 / 扇形叶）+ 7 种墙体（裂纹 / 分叉裂纹 / 宽裂隙 / 崩口碎屑 / 灰绿地衣 / 塌落碎石 / 墙根枯草），即 savana 装饰形状体系整体换戈壁色系 + 新画碎石色块。
  - 曾生成的 `savana.tmj` / `gobi.tmj` 示例地图与 spring 的 `to_savana` / `to_gobi` 门、地图名 i18n 已按需求移除（2027-01-01）。
- 版本：`ASSET_VER = 22`；`index.html` 已 bump `assets/registry.js?v=18`、`js/data.js?v=147`、`js/map.js?v=41`、`js/net/spawn.js?v=6`。

### 地图编辑器（已移出本仓库：独立项目 `florr-map-editor`）

编辑器已移出本目录，单开一个独立仓库（通用、不绑定本项目）：

- 源码：`https://github.com/VP-xudon/florr-map-editor`（本地 `D:\VP-xudon\florr-map-editor`）
- 在线使用：`https://vp-xudon.github.io/florr-map-editor/`（GitHub Pages 静态托管：浏览器内选 assets 文件夹、保存改为下载 tmj）
- 本地运行（可浏览文件夹 + 直接保存回磁盘）：
  ```text
  node server.js --port 8091 --assets <assets 文件夹>   # 仓库根目录执行；--assets 只是预填
  ```
- 本仓库只作为它的素材来源（assets 文件夹 = 本仓库 `assets/`）；以下模型/实现说明仍适用于该独立仓库，只是路径从 `map-editor/js/...` 变为 `js/...`，回归脚本在它的 `test/`（本仓库 `dev/_maptool/` 为旧副本，已不再维护）。

- 通用编辑器：不默认任何项目路径。启动后必须选择一个 **assets 文件夹**（含 `*.tsj` 瓦片库与瓦片图片，如 `assets/static/tiles/tileset.tsj`；通常还有 `static/maps/*.tmj`；根目录有 `registry.js` 时顺带提取生物名单）。服务端 API：`/api/editor/info|fs|assets|asset|file|save`（均按 `dir` 参数定位 assets 文件夹；地图路径相对 assets，也接受绝对路径）。本仓库示例 assets 文件夹 = `assets`。
- 载入 assets 后 `app.extractMeta()` 自动分析其中已有地图（最多 80 张）：对象类型与参数名 / 取值、`mobs` 里的物种候选、生成区预设（参数组合按频次排序）、`warp` 的 map / warp_point、`checkpoint.level`、地图 / 图层属性等；检查器里用于生成区「套用预设」、物种 chip（追加 `物种:1;`）、datalist 取值联想。新图 tileset 引用按 mapsDirDefault 到 tsjRel 的相对路径计算。
- 模型（单一 ¼ 格表 + 偏移格编辑，2027-01-01）：每个材质图层只维护一张 ¼ 格表 `pat(W×H)`（每格 4 bit：TL=8 TR=4 BR=2 BL=1）+ 每格变体 + 原始 gid（未改格原样写回）+ 例外表 `extraTiles`；`grid` 只是 `pat` 派生缓存。**没有自动侵蚀、没有模式切换**：编辑单位是**偏移格**（1 个瓦片大小、中心在瓦片角点，偏移半格；每个偏移格覆盖四周 4 个瓦片各 1 象限，地图边界只有图内部分照常编辑），渲染/碰撞/导出由 `layerTileAt()` 按图案动态解析瓦片。
  · 编辑原语 `paintOffsetCell(doc,db,layer,cx,cy,val,variant,outCells,coarseTile)`（cx∈[0,W], cy∈[0,H]，`offsetQuads` 列出 4 象限；整格原子生效）：ground = 清这 4 象限上方所有图层 + 铺地面（整格铺底）；wall = 写这 4 象限 + 清其它非地面图层同象限；overlay = 写这 4 象限 + 清上方叠层同象限（只有整格瓦片的桥/入口落在 coarseTile 整格放置）；橡皮擦当前层这 4 象限（地面/整格叠层整格擦）。`paintQuad` 仍作为单象限底层（油漆桶用），`paintMaterial` 为整格 4 象限批量绘制。
  · 对角保护：加象限形成 5/10 对角 → 整格跳过并 toast；清象限（擦除/被覆盖）剩对角或该材质无对应图案 → `trimAfterClear(..., clearedBits)` 在「不含已清象限」的可用图案里按覆盖最多 / 多占最少 / 邻格连通 / 上下半格优先收敛（如沙地 15 清一角 → 半格；半格被切一角 → 换另一半格，让草地露出偏移格形状缺口）。
  · 不同种地面接壤（2027-01-02）：`snapGroundPat` 给带半格图案的地面（desert/grass2/shipwreck_mahogany/shipwreck_weathered：3/6/9/12/15）做最近图案吸附（`2*覆盖-2*多占+方向偏好`，再比邻格连通）；**方向感知**：地面图层另存 `raw` 期望占位（用户真正画过的象限，`pat` 是吸附后显示图案），竖着画（竖向拖拽 / 竖着连续点击 / 竖长矩形，dir='v'）落左右半格 9/6、横着画（dir='h'）落上下半格 12/3、单点默认上下半格；`app.js` 连续点击相邻格 / 拖拽每一步把上一格一起重算并传 `dir`（`_lastClick`、`strokeTo`）。笔刷 N×N / 拖拽一步 / 矩形合并成一批走 `paintOffsetCells`（`paintCellQuads` 供油漆桶按格批量）；清除/擦除按显示图案 `pat` 收敛并把 `raw` 同步为结果（沙地 15 清一角 → 半格；半格被切一角 → 换另一半格）。测试 `test/ground-test.js`（含竖向拖拽/竖向点击/横向拖拽）。
  · 油漆桶 `bucketFillQuad`：¼ 格四邻接连通区域替换，逐格多轮避对角落笔；`bucketFill` 是 tile 坐标包装。
  · 画笔单位 = 偏移格（`state.brushSize` 1..7，笔刷条 1/2/3/5）；网格线画在瓦片中心（偏移格网格）；光标高亮偏移格（裁到地图内）；状态栏 `瓦片 (tx,ty) · 偏移格 (cx,cy) · 世界`。
  · 材质汉化：编辑器读取 assets 的 `static/i18n/zh_CN/materials.txt`（`Materials/<key>/Name=中文`，本项目已补全 67 个可见材质），缺文件退回内置 `MATERIAL_LABELS`。
  · 大材质碎片不显示：`db.js` 用 `mat.fragment`（`shipwreck_rim_*` / `ant_hell_shelf` / `hel_welt` / `shipwreck_breach`，以及 partial 且无 15、非密道叠层 {8,12,13}/{9,12,13} 的零碎单张如 `sewer_entrance2`/`shipwreck_entrance`）+ `mat.complete = !mat.fragment`；碎片不进材质面板与新建地图下拉（`!m.hidden && m.complete`），已有图层仍保留可编辑。完整地面 `desert`(沙地)/`grass2`(苔草=丛林地面)/`shipwreck_mahogany`/`shipwreck_weathered` 与密道叠层 `foliage/vine/seaweed/vent/root/tumbleweed` 正常显示（2027-01-02 修正：此前误把全部 partial 隐藏导致沙地/苔草看不到）。
  · 对象坐标全部自由（1px 精度）：已移除 `state.snap` 与顶栏「吸附」开关，`finishCreateRect` / `finishCreatePoint` / `dragMoveObject` / `dragResize` / `dragResizeDeco` / `placeDecoAt` / create-rect 都不再对齐格点。
  · 材质三类角色（`db.js` `mat.role`）：`ground` 地面（整格地板或 partial 带图案 15）；`wall` 墙体（quad 13 图案）；`overlay` 叠层（桥/入口等整格；树叶/藤蔓/海草/通风叶/树根/风滚草 partial 按 ¼ 格编辑）：叠加在最上面，不清除下方墙体/水体。
  图层插入顺序 地面（最后一个地面层之后）< 墙体（最后一个非叠层瓦片层之后）< 叠层（最上面）；新图默认整张铺满墙体、默认选中地面层。
  导出：未改格写回 origGid；改过格用 pat → `db.resolve` 取瓦片+翻转位（`gid | 0x80000000/0x40000000/0x20000000`），gzip+base64。
- 渲染防黑缝（`render.js`）：低倍率合成画布每格像素取整数（cellPx≤20，画布 W*cellPx × H*cellPx）且相邻格多盖 1px；直接绘制按屏幕像素取整（Math.round）并多盖 1px；编辑时合成画布只清自身矩形再重画。网格：瓦片线 + 半瓦片细线（tilePx≥26 时显示），光标高亮当前笔刷覆盖的 ¼ 格。
- 碰撞视图：与 `js/map.js` 的 `buildCollision()` 同口径（tileset objectgroup 多边形 → 48×48 细网格；`collisions !== false` 的可见瓦片层）；
  白=可通行、黑=碰撞、灰=密道（`collisions=false` / 名为 `shortcut` 的层）。改动 `js/map.js` 碰撞口径时记得同步独立编辑器仓库的 `js/collision.js`。
- 对象：`spawn_mobs` / `checkpoint` / `warp` / `shortcut` 有专用表单与渲染，其余类型与 `img` gid 图块通用保留、可视化、可编辑。
  · 生成区创建 = 逐点点击画多边形（工具 `create-poly`，点回第一个节点 / 双击 / Enter 闭合，Backspace 撤销上一点，Esc 取消；节点为自由坐标 1px）；选择工具下**点击多边形边新建节点**并可直接拖动（`onSelectDown` edge 分支）、拖节点、Alt+点节点删除。默认参数取 `defaultSpawnValues()`（提取的简单预设）。
  · 智能生成区：`confirmSmartZone` → 拖框 → `createSmartZones`：按 `COL.quadStandable`（48×48 掩码每象限碰撞占比 ≤25%）+ `DOC.quadHasMaterial/quadVisibleMat` 找框内可站立 ¼ 格 → 4 邻接连通块 → `outlinesForCells`（无洞用外轮廓 `traceOutline`；有洞贪心拆矩形避免把水塘/墙体包进生成区）→ 每块建一个 `spawn_mobs` 多边形（一步撤销）。
- 绘制工具：画笔（单位 = ¼ 格，`brushSize` 1..12，笔刷条 1/2/4/6/8；地面绿光标、墙体蓝光标、叠层金光标）、橡皮、矩形、油漆桶（`G`：`quadProvider` / `bucketFillQuad`，¼ 格连通填充）、吸管（按 ¼ 格吸取）、平移；`js/doc.js` 的 `paintQuad` / `paintMaterial` / `bucketFillQuad` 是唯一实现（`app.js` `paintQuadBrush` / `applyRect` / `bucketAt` / `pickAt` 只调用它们）。
- 回归脚本已随编辑器迁到独立仓库的 `test/`（`test1`~`test11`、`static-test.js`；素材文件夹用 `ME_ASSETS` 指定，默认 `../florr2/assets`）。

## 3. 目录与职责

| 路径 | 职责 |
|---|---|
| `index.html` | 唯一页面；固定顺序同步加载脚本；脚本/样式带 `?v=N` |
| `css/style.css` | 全部样式（HUD、背包、图鉴、聊天、设置、死亡界面等） |
| `js/main.js` | 启动：构造 `ASSET_LIST`、解析参数、`loadGardenData()`、`new Game()`、后台加载素材 |
| `js/util.js` | `TAU`/`clamp`/`rand`/`damp` 等工具、`Settings`、`fmtNum`、`emptySlots`、`ASSET_VER` |
| `js/assets.js` | `SpriteStore`：SVG 加载、裁剪缓存、红色剪影、图案包围盒、碰撞轮廓（`CONTOUR_N=96`） |
| `js/lang.js` | `I18N`：语言包注册、`t/tf/opt`、`{#A#B}` 格式、缺失键回退并显示 `<key>` |
| `js/data-load.js` | 同步 XHR 读 `assets/data/*.json` → `window.GAME_DATA`（服务端由 `loadWorld()` 读盘注入同一结构） |
| `js/data.js` | 读 `GAME_DATA` 构建 `PETAL_TYPES`/`MOB_TYPES`、掉落/生成/幸运/初始装备的派生与查询函数（数值表都在 `assets/data/`） |
| `js/cards.js` | `CardRenderer`：稀有度卡面、花瓣图形与 i18n 名称、多体布局、装填与血量阴影、画布池 |
| `js/ui.js` | UI 门面：窗口骨架、设置、背包/图鉴、卡槽与装填驱动 |
| `js/ui/tooltip.js` | 卡牌详情 canvas 与按钮提示 |
| `js/ui/drag.js` | 拖拽、飞卡、吸附与幽灵动画 |
| `js/ui/minimap.js` | 小地图三档模式与过渡 |
| `js/ui/touch.js` | 触控层：浮动摇杆 + `A`(reach) / `B`(detect)，桌面不创建元素 |
| `js/ui/debug-screen.js` | `F3` 分栏调试屏幕，控制碰撞箱与小地图生物点 |
| `js/ui/bossbar.js` | 顶部 Boss 血条（视野内离玩家最近的 `eternal` / `super`，最多 3 条） |
| `js/ui/transition.js` | 圆形转场：准备页与遮罩**都只保留圆外**，圆内露出游戏；`irisOpen` 半径 0→满屏、`irisClose` 满屏→0 |
| `js/map.js` | `garden.tmj` / `.tsj` 解析、翻转、碰撞、检查点、生成区、瓦片与小地图位图 |
| `js/ai.js` | `MobAI`：按 `type.slug` 注册的物种 AI 引擎 |
| `js/petal-effects.js` | `PetalFX`：花瓣主动/被动特效、脱轨、飞行、硬碰撞、仇恨吸引 |
| `js/mob-fx.js` | `MobFX`：生物特性与大招、场地实体种类（与 `PetalFX` 对称） |
| `js/sim/constants.js` | 模拟常量与纯规则：`SNAP_HZ/SNAP_DT`、`InvulnFX`、击退份额、花朵数值 |
| `js/sim/exit.js` | 实体生命周期引擎 `EntityFX`、`KINDS`、`createEntitySet` |
| `js/sim/physics.js` | `physicsPush`、`moveEntity`、击退与衰减 |
| `js/sim/status.js` | `StatusFX`：`ent.status = [{id,dur,value}]`，移速统一走 `speedMul` |
| `js/sim/crb.js` | `CRB`：读取 `assets/custom/crbs/` 的预制碰撞箱，唯一入口 |
| `js/sim/mob-shape.js` | 生物视觉尺寸表与 SVG 轮廓碰撞数学 |
| `js/render/spider-gait.js` | 蜘蛛八足步态（纯表现） |
| `js/sim/player.js` | `Player`：移动、装填、花瓣轨道、无敌、死亡与 `resetForSpawn` |
| `js/sim/mob.js` | `Mob`：AI 管线、血量、碰撞轮廓、绘制 |
| `js/sim/drops.js` | `DropCard`、掉落卡面缓存、粒子时长分级 |
| `js/render/render-util.js` | 绘制工具（颜色、圆角、精灵、血条），唯一 `roundRectPath` |
| `js/render/fx.js` | `DropSpark` / `Particle` / `DamageText` |
| `js/net/protocol.js` | 协议与生成参数、`FX_FIELDS`、`petalNetKey` |
| `js/net/server.js` | `LocalServer` 权威世界、`STEP_SYSTEMS`、`nextEntityId`、请求分发 |
| `js/net/client.js` | `Net` 接口、`LocalNet`、`WebSocketNet`（连接失败回退本地） |
| `js/net/account.js` | `AccountSystem` mixin：账户摘要 + 存档灌入会话、`serializeSession`、脏标记、`isAdminSess` 唯一权限闸门 |
| `js/account.js` | 浏览器端 `Account`：key 生成/持久化、`/api/*` 调用、离线判定、错误文案 |
| `js/ui/account-ui.js` | 左上角齿轮按钮 + 账户窗口（身份卡 / 名字状态 / 绑定或解绑微软账号 / 管理列表） |
| `js/ui/name-screen.js` | 官方「这朵漂亮的小花叫什么」取名整屏：绑定微软账号之后弹一次，取完永久锁死；游客不弹 |
| `js/ui/admin-modal.js` | 管理端「玩家详情」大弹窗：账户信息 + 封禁 + 可视化背包编辑（点/Shift/拖动），独立于窗口互斥 |
| `js/ui/ban-screen.js` | 封禁整屏提示：马卡龙红底 + Ubuntu 白字黑描边 + 年/月/天/时/分/秒倒计时，到期自动解禁 |
| `server/db.js` | `AccountStore`（`node:sqlite`）：表结构、key 绑定、游客号段、微软账号绑定（`oauth_links`）、存档、封禁字段、备份 |
| `server/api.js` | `AccountApi`：`/api/auth|rename|unbind|logout|ms/*|admin/*`（含 `admin/ban|unban`），限流、管理员鉴权（`isAdminId`：只看账户号，来源是 config.json 的 `adminIds`） |
| `server/oauth.js` | 微软 OAuth（授权码 + PKCE）：`startUrl` / `exchange` / id_token 校验（iss/aud/exp + JWKS）；`--oauth-dev` 走本站模拟授权页 |
| `server/config.js` | 本机配置读取（`config.json` / `--config` / `FLORR_CONFIG`）：微软 client id、secret、tenant、publicUrl、管理员账户号 `adminIds`（`createAdminIds()` 按 mtime 热读）、trustProxy |
| `server/geo.js` | 按请求头的国家码做访问限制（美国及其领地、巴西），命中返回 451 法律声明页 |
| `server/macaron-page.js` | 地区限制页 / IP 封禁页共用的整页模板（马卡龙红 + 白字黑描边 + 多语言文案） |
| `server.js` | Node 服务端：静态托管 + WebSocket + `vm` 加载同一套模拟模块，60Hz 世界 / 12.5Hz 快照，多会话，账户库与每日备份 |
| `js/chat.js` | 聊天频道、漂浮消息、指令解析与本地实现 |
| `js/game.js` | `Game`：主循环、输入、相机、渲染、快照镜像、事件、拾取、小地图 |
| `dev/check_versions.py` | 静态检查：引用、重名、i18n、版本号、跨文件契约 |
| `assets/data/*.json` | 游戏数据表（花瓣/生物/天赋/稀有度/等级/维基行为描述）——唯一数据源，详见下方「素材库目录结构」 |
| `assets/static/i18n/<code>/*.txt` | 官方语言包【原文件】；运行时由 `js/i18n-load.js` 同步 XHR 直接解析 |
| `js/i18n-extra.js` | 项目新增文案的唯一落点（F3、触控按钮等） |
| `assets/data/mob-shapes.js` | 离线预计算的生物轮廓与旋转轴心 |
| `assets/data/petal-metrics.js` | 卡面布局参数（`vb/t/sw`） |
| `assets/static/maps/*.tmj` | 官方地图；服务端启动时自动加载目录下全部 `.tmj`（每图一个世界），客户端按传送门懒加载目标图 |
| `scripts/` | 官方数据生成（`build_data_from_official.py`）、i18n 抓取、校验、`deploy.sh`（拉代码不碰库） |
| `tools/` | 离线图像处理：SVG 裁剪、碰撞轮廓、位图转矢量 |
| `map-editor/` | **已移出**：独立仓库 `https://github.com/VP-xudon/florr-map-editor`（在线 `https://vp-xudon.github.io/florr-map-editor/`），不再属于本仓库 |
| `docs/DEPLOY.md` | 部署/更新：库路径优先级、systemd、备份恢复、安全清单 |
| `docs/ADMIN_GUIDE.md` | 管理员手册：管理面板、账户/背包编辑、指令全表、调试工具、不可撤销操作 |
| `README.md` | 项目介绍 + 开服 / 更新 / 维护指南（面向拿到项目的人） |
| `.codebuddy/` | AI 助手的历史计划与临时脚本，不属于运行代码 |

### 素材库（`assets/`）目录结构（与官方 CDN 对齐，2026-12-27）

官方 `https://static.florr.io/<versionHash>/` 的目录是：`mobs/<id>.svg`、`petals/<id>.svg`、
`static/tiles/*.tsj|*.svg`、`static/maps/*.tmj`（含 `br/*`）、`static/i18n/<code>/*.txt`。
本仓库 `assets/` 就是官方 CDN 的镜像 + 两块自建目录：

| 路径 | 内容 |
|---|---|
| `assets/mobs/*.svg`、`assets/petals/*.svg` | 官方生物/花瓣原始 SVG（与官方路径一致） |
| `assets/static/tiles/`、`assets/static/maps/` | 官方瓦片库与地图（与官方路径一致） |
| `assets/static/i18n/<code>/*.txt` | 官方语言包原文件（官方路径 `static/i18n/`；由 `js/i18n-load.js` 同步 XHR 解析） |
| `assets/data/*.json` | **游戏数据表（唯一数据源，不在 js 里硬编码）**：`rarities.json`（稀有度顺序/配色/权重/护甲/合成率/幸运/飘字色 + `combatTypes` 伤害/体质类型倍率表与配色）、`levels.json`（1~300 级 XP 表）、`petals.json`（官方 127 花瓣 + 本地 starowo：`list[].rarities` 逐档数值与类型、白名单、多体数量、阵型、数值显示、`traits` 行为字段）、`mobs.json`（官方 81 生物：`list[].rarities` 逐档数值与类型、`drops`、元数据；外加 `traits`/掉落分布表/生成组与权重/别名/上限）、`talents.json`（天赋树）、`behaviors-mobs.json` / `behaviors-petals.json`（维基行为描述 + `local` 本地实现关联） |
| `assets/data/mob-shapes.js`、`petal-metrics.js` | 离线碰撞轮廓 / 卡面布局（生成数据 JS，仍由 `<script>` 直接加载） |
| `assets/custom/{ui,entities,crbs}/` | 本仓库自制素材：UI 图标（维基/自绘）、渲染专用实体贴图、预制碰撞箱 `.crb` |
| `SOURCES.md` | 素材来源与许可说明 |

**数据表加载链（两端同一份结构）**：浏览器 `js/data-load.js` 在 `data.js` 之前同步 XHR 读
`assets/data/*.json` 拼成 `window.GAME_DATA = { rarities, levels, petals, mobs, talents, behaviors:{mobs,petals} }`；
服务端 `server.js` 的 `loadGameData()` 读盘注入 `sandbox.window.GAME_DATA`（`WORLD_SCRIPTS` 不加载 data-load.js）。
`data.js` / `talents-data.js` 在解析期直接读它构建 `PETAL_TYPES`/`MOB_TYPES`/`TALENTS`，缺失会立刻抛错。
改数值/加花瓣/加生物/加天赋 = 改 `assets/data/*.json`（改完把 `index.html` 对应 `?v=` 或 `ASSET_VER` 递增）。
**数值来源**：花瓣/生物的逐档数值与伤害/体质类型由 `scripts/build_data_from_official.py` 从
`docs/api-offical-data/official/catalog.json`（官方 client.wasm 导出）生成；`orange` 数值、`moon_rock` 半径、
`heavy` 隐藏 `rotSpeed`、`starowo` 与所有行为/生成/掉落分布表为本地保留项。旧的 `registry.js` 及其 wiki 抓取脚本已删除。
**伤害类型 × 体质类型**（`rarities.json` 的 `combatTypes`）：`normal/poison/lightning/blunt/pierce/soft` ×
`normal/armored/tough/soft` 倍率表；`_dmg(from, armor, dmgType, bodyType)` 统一乘倍率，`poison/lightning` 无视护甲；
每个稀有度数值表的 `types` 只记录非 `normal` 的类型；**属性只在 ultra 及以上生效**（common~mythic 按 normal 裸数据，悬浮框也不显示类型）；悬浮框在非 normal 的数值后追加彩色括号类型名，并在主框旁平行开一个无分割线的小框列出 `<类型> vs:` 的非 1 倍率条目（名字用对应属性色、倍率用 >1 绿 / <1 黄）。

**维基行为描述 ↔ 本地实现关联**：`assets/data/behaviors-mobs.json` / `behaviors-petals.json` 来自
`docs/official-data/behaviors-*.json`（远端 2026-12-27 引入；旧的官方数值快照已移除，数值以 `docs/api-offical-data/official/catalog.json` 为准），保留官方字段（`status/move/attack/summary/notes/rarityGates/aggro/idle/pursuit/speedClass/attackKinds/defenseKinds/...`；
花瓣为 `ability/activation/params/buff/stackable/firstRarity/reloadSeconds/...`），并给每条加 `local`：
- 生物：`{ implemented, spawnable, aiKey, aiSource, aiFields, mobFx, mobFxUltimate, mobFxFields, traits, wikiAggro, localHostility }`
  —— `aiKey` 是本地 `MobAI.defs` 的实现键（已注册物种 = 自己的 slug，未注册 = 通用 `wander`）；
  `data.js` 把 `type.aiKey = local.aiKey`（AI 实现选择由数据驱动），并把整条记录挂到 `type.behavior`。
- 花瓣：`{ implemented, enabled, fx, fxSource, fxFields, traits }` —— `fx` 是 `PetalFX.defs` 的注册键（`accessory`/`default` 为未注册），
  整条记录挂到 `type.behavior`。

## 4. 加载顺序

`index.html` 中脚本顺序有硬依赖：

```
util.js → assets.js → i18n(en_US/zh_CN) → lang.js → i18n-extra.js
→ data-load.js → mob-shapes.js → data.js → talents-data.js → petal-metrics.js → cards.js
→ ui.js → ui/tooltip.js → ui/drag.js → ui/minimap.js
→ map.js → ai.js → petal-effects.js
→ sim/constants.js → sim/exit.js → mob-fx.js → render/render-util.js
→ sim/physics.js → sim/mob-shape.js → sim/player.js → sim/mob.js → sim/drops.js → render/fx.js
→ net/protocol.js → net/server.js → net/client.js
→ chat.js → ui/touch.js → ui/debug-screen.js → ui/name-screen.js → ui/account-ui.js → ui/admin-modal.js
→ ui/bossbar.js → ui/transition.js
→ game.js → main.js
```

- `lang.js` 先于 `data.js`：`RARITIES` 与花瓣名在加载时取译文。
- `data-load.js` 先于 `data.js` / `talents-data.js`：数据表在解析期就构建类型表。
- `sim/constants.js` 先于所有读取 `SNAP_DT` 的模块。
- `net/protocol.js` 先于 `server.js` / `client.js` / `game.js`：`FX_FIELDS` 与 `petalNetKey` 的唯一声明。
- `i18n-extra.js` 先于 `data.js`：花瓣/生物名在 `data.js` 构建类型表时就取译文，晚于它会
  让新增名称（如 Moon Rock 的卡面短名）永远回落 registry 英文全称；它也早于 `game.js`，
  因为 `DebugScreen.init` / `TouchCtl.init` 在 `Game.init()` 读取这些键。
- `main.js` 末尾 `boot()`：`UI.init()` → `loadGardenData()` → `Game.init()` → `Game.start()` → 全部预热 → `UI.hideLoading()` → `UI.showConnect()`（准备页）。
- Loading 蒙版【绝不提前撤】，依次等待：
  `CardRenderer.prewarm`（全部花瓣的 fetch / `getBBox` / dataURL / Image 解码 + 128/256px 实体位图）→
  `MobFX.prepareAssets`（尾针空壳 / 无触角身体 / Pollen，内部 fetch 自带超时且派生素材改为 await）→
  `SpiderGait.prewarm` / `AntArt.prewarm`（步态与蚂蚁分件图真正解码）→
  `SpriteStore.loadAll`（清单素材 + 所有派生素材，失败自动重试 3 次，判定必须 `naturalWidth > 0`）→
  瓦片位图（地图实际用到的 `svg#flags` 组合全部 `canvasFlip` 到 288px）→
  首屏生物位图/轴心/轮廓（`SpriteStore.prewarmMobs`，按实体真实 `drawSize`；同时完成全局裁剪框标定）→
  字体就绪（最多 5s）→ `UI.prewarmWindows`（背包整表与合成舞台/列表在隐藏窗口里建好并统一重绘）→
  小地图位图（含 `_mmFullPx` 全图大图，不再用 800ms 定时器）。
- 字体回调（`cards.js` / `ui/tooltip.js` 的 `document.fonts.load().then(repaintAll)`）用 `window.__uiBooted`
  拦住 Loading 期间的重复全量重绘；迟到字体才在撤蒙版后补一次。
- 加载蒙版：纯黑底，上方 120px 蜘蛛动画由 Worker + OffscreenCanvas 在【独立线程】绘制
  （`UI.js` 的 `LOADING_SPIDER_WORKER` 复刻 `assets/custom/ui/spider_loading_sequenced.svg` 的 8 条腿与 4.8s 关键帧，
  直接画白蛛；主线程同步预热不再冻住它）。不支持 `transferControlToOffscreen` 时退回内联 SVG + `invert(1)`。
  动画与文字间距 40px，下方 36px Ubuntu 白字「Loading...」。蒙版【至少展示 5s】（不足则补等）。
- 加载完成的退场序列（`UI.hideLoading()`，蒙版【先不撤】）：
  ① `#loading.fade-out`：蜘蛛动画与 Loading 文案整体渐隐（450ms）；
  ② 内联 `assets/custom/ui/studio-logo.svg`（已翻成白色，居中 220px 适当缩放）播放一次，
     等内部最长关键帧 `sunrise` 结束（animationend，8.5s 定时器兜底，reduced-motion 也不挂死）；
  ③ 停留 2s；
  ④ `#loading.gone` 整块蒙版渐隐 450ms 后才 `display:none`，露出已在跑的游戏画面。
- Loading 退场后进入**准备页**（`#connect`，花园瓦片 `grass_c_0.svg` 平铺背景）：
  中央 Ubuntu 白字黑描边的 `Connecting`，连上后文字快速缩小、中间的 `Ready` 按钮快速放大（`connect-btn-in`）。
  **点 Ready 才 `joinServer()`**：此前 `Game.update()` 首行 `if (!this.joined || !this.net) return;`，
  世界不推进、实体不生成、服务端也没有该会话。连不上 WebSocket（4s 超时）时回退 `LocalNet`，点 Ready 即本地模拟。
  logo 的 SVG 文本在 `UI.init` 时预取（`_studioLogoSvg`），退场时不再等网络。
- 预热任务全部【协作式让帧】：`boot()` 的 `yieldFrame()` 在每个阶段之间、瓦片每 8 组、
  生物位图每 8 项、卡面每 8 张、背包每个稀有度分组后各 `await requestAnimationFrame`。
  同步长任务会占满主线程让 SVG 动画"播一下就冻住"；末尾不再 `repaintAll`（会再堵一次）。
- 全部完成才 `UI.hideLoading()`；30 秒未完成显示慢加载提示但继续等待。
- 卡面有两套独立缓存：`SpriteStore.images`（世界实体）与 `CardRenderer` 的 `_raw/_tinted/_imgCache`（卡面）；
  只加载前者仍会在首次开背包时集中 fetch + 强制重排，所以两者都必须预热。

主要全局：`RARITIES`、`RARITY_ORDER`、`PETAL_TYPES`、`MOB_TYPES`、`PETAL_BY_ID`、`MOB_BY_ID`、
`I18N`、`SpriteStore`、`CardRenderer`、`UI`、`PetalFX`、`MobFX`、`InvulnFX`、`EntityFX`、
`StatusFX`、`MobAI`、`Chat`、`Settings`。

## 5. 主循环

`Game.start()` 由 `requestAnimationFrame` 驱动；`dt` 上限 0.25s，固定步长 `STEP = 1/60`，
`MAX_STEPS = 3`（一帧最多补 3 步，多余丢弃）。上限过高会让低帧率下每帧补更多步，
形成掉帧 → 补步 → 更慢的正反馈。

`perf.fps / perf.sps` 由主循环按 rAF 间隔与实际模拟步数统计，F3 只负责显示。

`Game.update(dt)` 顺序：

1. 读输入，推导方向与 `mode`（`normal/reach/detect`）。
2. 本地玩家预测 `player.update(...)`。
3. 上行 `loadout` + `input`，`net.step(dt)` 推进服务端并收快照/事件。
4. `_tickMobViews(dt)`：视图插值与动画计时；屏幕外只贴位置。
5. 玩家与生物推挤（`physicsPush`），先用平方距预筛。
6. 死亡界面、仇恨清理、地面卡/掉落/粒子/飘字。
7. 相机夹紧、抖动衰减、F3 刷新（仅打开时，限频 5Hz）。
8. 记 `perf.updateMs / renderMs / frameMs`。

## 6. 网络

- `Net` 是接口；`LocalNet` 进程内持有 `LocalServer`；`WebSocketNet` 连接失败（4s 超时）时回退 `LocalNet`。
- **连接与入服是两步**：`connect()` 只建传输（`WebSocketNet` 打开 `/ws`，不建玩家），
  `join({name, loadout})` 才发 `{t:'join'}`，服务端 `addSession(sessId)` 后回 `{t:'joined'}`。
  `LocalNet` 也只在 `join` 时才 `attach` + `start`。`Game.connectServer()` / `Game.joinServer()` 由准备页驱动。
- **多会话**：`LocalServer.sessions` 持有每会话各自的 `player` / `inventory` / `pending*` / 复活点，
  `this.player` / `this.inventory` / `pending*` 是主会话的兼容代理（`attach(map, null)` 不再凭空建 0 号会话）。
  事件分发 `_event(sessId)` / `_broadcast` / `_fanoutEvents`：`hurt`、`respawned`、指令回执按会话定向，
  `dmg` / `kill` / `chat` / `sys` 广播；`_combatTickFor(p)` 让伤害归属到具体会话。
- 【后台标签页】rAF 在非焦点标签页会被完全停掉，本地模拟（LocalNet）随之冻结。
  `Game._startBgPump()` 用一个 100ms 计时器兜底：距上一帧 rAF > 250ms 就自己 `_pump(now, true)`
  （只算不画，单次最多补 1.5s）。切回前台时立刻补一次并 `net.resync()`。
  **rAF 与兜底计时器共用 `_pump`**，绝不双重推进。
- 【断线自动重连 + 悬浮框】客户端只按一条判据：**多久没收到快照**（`Game._tickNetHealth`）。
  · `> NET_LOST_MS`(1.2s) -> `UI.setNetLost(true)`：屏幕**上半部分中央**显示
    `Connection Lost, Reconnecting...`（`#netLost`，`top:24%`，不贴顶边缘），同时每 1.5s 重试一次。
  · `> NET_FORCE_MS`(6s) -> `net.resync(true)` 强制换一条连接（socket 看着活着也可能是僵尸）。
  · `> NET_GIVEUP_MS`(25s) -> `Game.returnToStartScreen()` 回开始界面重新 Connecting -> Ready。
  · 收到任何一份快照就 `_clearNetLost()`：悬浮框**立刻消失**，继续玩（不打断）。
- 【掉线保留 + 原地接回】服务端 WS 断开不再立刻 `removeSession`，而是 `detachSession(id)`
  （玩家实体/背包/待合成全留着，`DETACH_GRACE`=30s 后才 `purgeDetached` 真删；
  掉线会话不进 `_fanoutEvents`，避免事件堆 30s）。客户端重连时 `join` 带 `resume: <旧会话 id>`，
  服务端能接回就回 `resumed: true`（同一个玩家，位置/血量/背包不变）；
  接不回才新建会话并回 `resumed: false` -> 客户端 `_afterReconnect({gone:true})` -> 回开始界面。
- `WebSocketNet.onclose` 里非主动关闭会 `_scheduleReconnect()`（1s→10s 退避），
  成功后回调 `Game._afterReconnect(info)`（作废位置权威点、清远端玩家视图、重拉背包）。
- `server.js` 启动时 `addSession(0)` → `removeSession(0)` 预生成世界，避免首个玩家入服时超时。
- 服务端用 `vm` 复用前端模拟模块（`WORLD_SCRIPTS`）。**`js/cards.js` 也是真加载的**：
  多体实体数量（`lightSubCount`）、阵型布局（`entityFormationLayout`）、直径换算（`lightDRatio`）
  只有一份实现。**不要再给 `CardRenderer` 写桩** —— 以前用桩替掉它，`entityFormationLayout`
  返回 null，peas / orange / stinger 的所有子实体就堆在同一个点上（看起来只剩一个）。
- `join` 的 loadout 只上行 `{key, rarity}`，形态与数值由服务端按类型表还原，不采信客户端自报。
  **但卡对象身份必须按槽位复用**（`syncLoadout` 里 key/rarity 没变就沿用旧对象）：
  `_tickReload` 用 `r.card !== c` 判"这一格换了卡"，每次上行都新建卡对象会让**所有**槽位
  被判成刚换上 -> 全部重新装填（表现就是"卸下一张，所有花瓣一起消失重装"）。
- 权威状态（生成、移动、碰撞、战斗、击退、聊天路由）在 `LocalServer`；
  本地玩家在客户端预测，服务端跑同一套物理校验。
- 上行：`{t:'input'}`、`{t:'loadout'}`、`{t:'respawn'}`、`{t:'chat'}`。
- 下行：`{t:'snap'}`、`{t:'evt'}`。

### 6.1 数据权威：库是唯一事实源，内存只是写穿缓冲

- **写穿**：`markDirty()` 在同一个 tick 末尾把会话写进 SQLite（`rev = rev + 1`），
  所以"库里那份"永远是最新的，不存在"内存比库新"的窗口。
- **乐观锁**：会话记着 `stateRev`，写库时 `UPDATE ... WHERE id=? AND rev=?`。
  条件不成立 = 库被外部改过（管理端 / 手工 SQL / 另一个进程）→
  `reloadAccountState()` **用库覆盖会话**，绝不拿内存旧值回写。
- **`profile` 读库**：`server.js` 注入 `srv.loadAccountState`，`handleRequest('profile')`
  发现 `rev` 与会话不一致就先重灌再序列化。客户端拿到的永远是库里那份。
- **客户端零持久缓存**：`localStorage` 只存身份 key，Cookie 只存界面设置。
  背包镜像 `UI._gc` 只由服务端回执整份覆盖，**客户端不给自己造默认卡**。
- **发卡只有一个入口**：`invRequest` 的 `grant`（管理员，`/give` 走 `req` 到服务端）。
  客户端 `add` / `return` 必须有 `taken` 台账（take 过但还没装备的那张）才能加，
  否则改个 op 就能凭空造 eternal。
- **装备归属**：`syncLoadout` 把新旧槽位当多重集做差，新增的卡必须能从 `taken` 扣；
  被卸下的卡由**服务端**退回背包并发 `invSync`，客户端不再自己 `add`。
  管理员 / 单机（`accountsEnabled=false`）豁免 —— 那里的库存是 ∞。

### 6.2 部署：代码可 pull，库不被覆盖

见 `docs/DEPLOY.md`。要点：

- 数据库路径优先级 `--db` > `FLORR_DB` > `FLORR_DATA_DIR` > `<仓库>/data/online.db`；
  用环境变量指定时不再交互询问（systemd/pm2 下零配置初始化）。
- `data/` 在 `.gitignore` 里；`scripts/deploy.sh` 只做 `git reset --hard`，
  **从不 `git clean`**（`-x` 会把 data/ 清掉）。
- 静态托管**拒绝** `data/`、`server/`、`dev/`、`docs/`、`scripts/`、`tools/`、
  点开头的路径与 `*.db*` —— 库里有密码哈希和全部 key 哈希，绝不能被下载。
- `AccountStore._migrate()` 只加列不改数据，老库启动时自动补 `rev`。

### 6.3 安全边界（改网络/账户代码前先读）

| 面 | 规则 |
|---|---|
| 身份 | 浏览器 32 字节随机 key，库里只存 `sha256`；`auth_keys` 是唯一事实源。**没有密码**：身份来自这台浏览器的 key，或账户已绑定的第三方 subject（Microsoft / GitHub / CP / 洛谷） |
| 绑定 | 绑定/登录先 `POST /api/ms/start`（key 在 JSON body），再跳转微软授权页并回到 `GET /api/ms/callback`。state 只含一次性事务号；服务端内存保管 key/PKCE verifier，并用独立 HttpOnly Cookie 绑定发起浏览器，PKCE 走 S256；id_token 校验 `iss`/`aud`/`exp` 与 JWKS 签名 |
| 会话 | 重连要过两关：账户一致 **+** `resumeToken`（`joined.rt`，每次入服轮换） |
| 名字 | **官方口径：只在绑定第三方账号之后取一次，取完永久**。游客改名一律 `403 name_guest_locked`（名字是系统发的 `Guest #1234`）；绑定之后 `rename` 成功即写 `name_locked=1`，之后 `403 name_locked`。规则照官方取名画面：`3~13` 字符、只允许字母数字与 `-_`、至少 3 个字母数字、不能连续 `-_`（`server/db.js` 的 `validateName`）。唯一出口是管理端 `/api/admin/update` 的 `name` / `nameLocked`（配置管理员均可，属于客服操作） |
| 换绑 | 管理端 `/api/admin/rebind {id, provider, subject}`：**只解这一个 provider 的旧绑定**再绑新的（`microsoft` / `github` / `cpoauth` / `luogu`；洛谷填 UID、GitHub 填用户名或数字 id、CP 填 sub，前缀归一在 `_adminRebind` 里做）。目标 subject 已被别的账户占用时 `409 link_taken`，不做存档合并。`/api/admin/unbind {id, provider}` 给了 provider 就只解这一个，没给就解全部 |
| 退登 | 三个粒度（`/api/logout`）：`{}` = 本设备（解绑这枚 key，游客号没人了就回收）；`{all:true}` = 其它设备（保留本机）；`{scope:'all'}` = 全设备（删掉账户上的**全部 key 含本机**，`oauth_links` 原样保留 —— 所以之后还能用第三方登录回到同一个号）。三种都会 `kickKey` 把拿着旧 key 的连接踢掉。客户端 `Account.logoutDevice / logoutOthers / logoutAll`，`_dropKey()` 同时清 localStorage 与 cookie |
| 管理员 | 唯一判定来源 = `config.json` 的 `adminIds`。内部主键用 `id:N`，数字展示 UID 用 `uid:N`，游客展示 UID `gN` 可直接写；裸数字兼容按内部 ID 解释，发生 ID/UID 歧义时 fail closed 并提示。`createAdminIds()` 按文件 mtime 热读，`_admin()` 每次现判；库里的 `is_admin` 仅由 `_syncAdmin()` 对齐，不看第三方 email / oid / 名字，也没有默认管理员账户 |
| 撞库 | **不再有密码，也就没有撞库锁**。`/api/*` 走每 IP 令牌桶（`maxAuth`/5 分钟，90 次），封禁 IP 在 OAuth 入口同样拦 |
| 来源 | `ipOf()` **默认不信 `x-forwarded-for`**（只用 socket 地址）；部署在可信反代后面时加 `--trust-proxy` 才读 |
| 洪泛 | WS 每连接限制完整帧 128/s（突发 256）、原始入站字节 128 KiB/s（突发 512 KiB）、单帧/完整消息 256 KiB、分片 64、输入缓冲 512 KiB；输出帧 1 MiB、发送队列 2 MiB；聊天另有消息频率/长度限制；每 IP 最多 4 条 WS 连接（`MAX_CONN_PER_IP`） |
| 改包 | **血量上限由服务端算**（`baseMaxHp + soilHp`，`?hp=N` 只在单机生效）；移动方向模长钳 1；装备必须对得上 `taken` 台账 |
| 跨站 | `/api/*` 只收 `application/json` 且校验 `Origin`；WS 握手校验 `Origin` |
| XSS | 聊天正文一律 `textContent`；CSP 只允许同源脚本 + Google Fonts |
| 泄露 | 静态托管黑名单见 6.2；`securityHeaders()` 给所有静态响应加 CSP/`nosniff`/`DENY` |

回归：`node dev/_test_security.js`（71 项：静态文件黑名单、CSP、Content-Type、Origin、resume 凭证、
凭空造卡、rev 冲突、XFF 伪造、登录/注册接口已删除、微软绑定→换设备登录→接回同一存档、
管理员只看 config.json 的 adminIds（账户号，热读）、解绑、游客不能改名、绑定后取名一次即锁死、取名规则、管理员换绑/解绑、封禁审计）。
测试用 `--oauth-dev` 跑本站的模拟授权页，
不联外网。
- **背包与合成是服务端权威**：`LocalServer.inventory`（`type.key|rarity -> 数量`）是唯一库存，
  客户端 `UI._gc` 只是回执镜像（由 `_applyInventory` 整体覆盖）。所有增减都走
  `net.request('inv', {op, key, n})` → `invRequest`，它核实数量、算完结果后回传**整份**新背包。
  op：`get` 拉镜像 / `take`·`return`·`add` 装备与拾取 / **`load` 装载（点击就扣料）** /
  **`unload` 卸下（返还）** / **`craft` 合成** / **`takeResult` 领取结果**（无 key，放在 key 校验前）。
  `pendingCraft = {key, n}` 是服务端记录的"已扣、待合成"材料：`load` 先返还上一批再扣新的 n；
  `craft` **只消费 pending**（不采信客户端传来的 n/target），剩余 1~4 张转成新的 pending
  继续留在装载槽（与客户端 `st.count` 一致），卸下时才返还。
  `pendingResult = {key, count}` 是**服务端存储的待领取成品**：`craft` 只挂起、不写 inventory，
  所以背包和合成列表都不会提前显示结果；点结果卡（`takeResult`）或被下一拨/卸下"替下"时
  才真正计入 inventory。目标由 `craftTargetOf` 从材料稀有度推导，概率取 `assets/data/rarities.json` 的 `craftChance`（`data.js` 的 `CRAFT_CHANCE`）。
  入服（`Game.joinServer`）后拉一次背包镜像；Loading 与准备页阶段不建会话。
- 快照频率 `SNAP_HZ = 12.5`（`SNAP_EVERY_TICKS = 2`，见 `js/sim/constants.js`），`LocalNet.step` 按 `SNAP_DT` 累加并保留余量后下发。
- 快照内容（按会话 `snapshot(dt, sessId)`）：`player`、`petals`（本会话，按 `petalNetKey` 定位）、
  `players`（其他玩家及其花瓣）、`ents`、`webs`、`projectiles`。
  `players[]` 除位置/血量/装备/花瓣外还带表现字段：`facing`、`hurtT`、`deathRot`、`invuln`、
  `mode`（眼睛形状）、`poison`（中毒脸色强度）、`burrow`（遁地开关）。
  **凡是远端要播的动画，都必须有对应的快照字段** —— 远端不走 `Player.update`，
  没有字段的计时会永远停在第一帧。
- 远处生物瘦身：近处发完整对象 + `FX_FIELDS`；**远处的只发扁平坐标 `farMobs: [x0,y0,…]` + `farTotal` 计数**。
  客户端只给近处建视图，远处坐标收进 `_farX/_farY/_farN`，供 F3 小地图全图显示与 F3 人口/休眠统计；
  服务端视野内但超出客户端近视图半径的那一圈由客户端自己补进 `_farX/_farY`。
- 全图预装：`WorldSet.addWorld` 创建世界时立即 `_autoInit(true)` → `initMap()` 一次铺满全图
  （开服时所有地图一起铺，LocalNet 在 `registerMap` 时铺）；不再等玩家进图、也不再分帧懒铺
  （旧 `_bootFill` / `bootFill` 已废弃）。`initMap` 失败残留的缺口由维持逻辑补足。
- 人口维持：`sysSpawn` 每 `SPAWN_INTERVAL`(0.1s) 调 `spawnOne()`，按各区缺口补人口，
  缺口大时单轮最多补 `SPAWN_BATCH_MAX`(32) 只（全图被清空也能几秒内补满）；
  **没有玩家的世界 `step()` 也会跑 `sysSpawn`**，空世界照样补足（AI 仍冻结）。
- 事件：`dmg`、`kill`、`hurt`、`chat`、`sys`、`respawned`、`teleported`。
- 客户端差分镜像：新 `netId` 建视图，消失的播放退场后回收；`px/tx/blend` 插值。
- 远处生物休眠：半径**不是固定值** —— 客户端每帧把可视半径（视口半对角线 + 相机偏移，
  已含 Antennae 缩放）随 `input.viewR` 上行，服务端 `activeR() = max(MIN, viewR + PAD)`；
  客户端从未上报时才退回 `MOB_ACTIVE_R = 2200`。休眠个体不跑 AI/物理，但仍下发人口（小地图使用）。
- 醒/睡判定的唯一入口是 `LocalServer._isAwake(m, p, R)`（分区 / 周期唤醒 / 每步休眠共用）。
  **多节生物按整条链判定**：锚点取 `m._head`（链头），半径加 `head._chainLen`（整链长），
  否则链尾进视野时链头还在睡，`_solveChains` 没有头可解 —— 表现就是"半条蜈蚣僵住"。
  某一节死亡导致断链时，新段首要重置自己和后续所有节的 `_head` 与 `_chainLen`。
- 生物互相推挤用均匀网格宽相位：格距 192px，按最大半径扩圈，`_pseq` 保证每对只算一次。
- 新增网络实现只需实现 `Net` 子类，客户端代码不变。

### 6.4 封禁与地区限制

**封禁（账户级）**
- 存储：`accounts` 三列 —— `ban_until`（解禁时刻，unix 秒，0 = 无）、`ban_perm`（永久）、`ban_at`（审计）。
  **两者分开存**，"永久"不必依赖一个会到期的魔法时间戳。
- **到期自动解禁不写库**：`AccountStore.row()` 里 `banned = banPerm || banUntil > now()`，
  读的时候自然失效。所以不需要任何定时任务，也不会出现"库没清、人还在封"。
- 接口：`POST /api/admin/ban`（`{id, amount, unit, perm}`）、`/api/admin/unban`（`{id}`）。
  单位 `minute|hour|day|month|year`，**1 月 = 30 天、1 年 = 365 天**（固定值，不做日历运算），
  上限 100 年（更久请用永久）。
- **封禁中不允许改剩余时间**：`_adminBan` 见到 `target.banned` 直接回 `409 already_banned`。
  这是业务规则（一次封禁 = 一次管理操作，时间不可微调），改时长必须先 `/unban` 再重新封。
- 封禁立刻生效：在线的话 `kick(id)`；WebSocket `join` 里再挡一次（改过的客户端也进不来）。
- 不存在固定 ID 的 root 管理员；所有当前由 `adminIds` 授权的账户走同一套管理接口规则，不能封禁或删除自己。若要撤销管理员身份，应从 `adminIds` 移除该身份；删除账户不会回收其内部 ID。
- 客户端：`/api/auth` 的摘要带 `banned / banPerm / banUntil`，`BanScreen.check(Account.me)`
  命中就铺满整屏并**跳过准备页**（准备页背景就是游戏地图，封禁期间不该露）。
  到期后 `BanScreen` 先 `Account.refresh()` 问服务端，确认不封了才 `location.reload()` ——
  **绝不凭本地时钟自己解禁**（改系统时间就能绕过）。
- 倒计时显示按 **12 月 = 1 年** 折算（`formatRemaining`）：月固定 30 天、年固定 365 天，
  各算各的会出现"1 年 12 月"这种读起来就错的数字。

**地区限制（`server/geo.js`）**
- 受限：`US` 及其领地 `PR GU VI AS MP UM`，以及 `BR`（巴西的州与属地共用同一国家码）。
- 国家码从请求头读（`cf-ipcountry` / `x-vercel-ip-country` / `x-country-code` / `x-geoip-country` / `x-real-country`）。
- **没有国家码一律放行**：本地开发、直连 IP、内网都不带这些头，当成受限会让开发者连自己的页面都打不开。
- 命中后整站返回 `451`，正文只有一张法律声明页（马卡龙红 + 白字黑描边，按 `Accept-Language` 选语言），
  **不加载任何站点资源**（连 index.html / 素材都不发）。
- 测试：环境变量 `GEO_COUNTRY=US` 强制指定国家码。

**IP 封禁（`banned_ips` 表，独立于账户封禁，一律永久）**
- **单独成表**而不是给 `accounts` 加列：一个 IP 可能对应多个账户，封的是"来源"不是"这个人"。
  表里**没有到期字段** —— 永久是设计，不是"很久以后到期"。
- 接口：`/api/admin/banip`、`/api/admin/unbanip`、`/api/admin/iplist`。
- 三个拦截点，缺一个就等于没封：
  1. HTTP 入口（`http.createServer`）—— 403 + 马卡龙提示页，**排在地区限制之前**
     （IP 封禁是人工下的，提示要说"是你被封了"，不是含糊的"本地区不开放"）；
  2. `AccountApi.handle` —— 403 `{error:'ip_banned'}`，排在限流桶与鉴权之前；
  3. WebSocket `upgrade` —— **握手前**就回 403，连连接都不建立。
- 封禁时立刻 `kickIp(ip)`：断开该 IP 上所有连接并移出会话（否则他能玩到自然掉线）。
- **不允许封自己当前的 IP**（`self_ip`）：会把自己锁在门外且无界面可自救。
  停服解封的唯一口子：`node server.js --unban-ip <ip>`。
- IP 归一化（`normIp`）是匹配正确性的前提：`::ffff:1.2.3.4` → `1.2.3.4`、`::1` → `127.0.0.1`。
  不做归一就会出现"封了 127.0.0.1，实际请求是 ::ffff:127.0.0.1，永远匹配不上"。
- `accounts.last_ip` 记录 `/api/auth` 最近访问 IP，管理端据此"就地封禁这个 IP"——否则管理员根本不知道该封哪个地址。
- 封禁集合在内存里缓存（`_ipSet()`），只在 `banIp`/`unbanIp` 时失效 ——
  每个静态资源请求都查一次 SQLite 是纯浪费。
- **注意**：`ipOf` 优先取 `x-forwarded-for`（与限流同一口径）。这要求部署在可信反代
  （Cloudflare / Nginx）之后；**直接把端口暴露到公网时，客户端可以伪造这个头绕过 IP 封禁**。

### 6.5 多窗口 / 同一枚 key 的一致性
同一浏览器里所有窗口共享 `localStorage` 的那枚 key，因此它们指向**同一个账户**。
身份一变，所有窗口必须立刻一致 —— 否则旧窗口会拿着失效身份继续写存档。

**服务端：换身份时按 key 踢人，不是按账户**
- `state.keyHash` 在 join 时记下（`store.keyHash(key)`）。`login` / `register` / `logout`
  成功后调 `kickKey(hash)`：把**拿着同一枚 key 的所有连接**踢掉（reason `identity`）。
  按账户踢不够 —— key 重绑之后，那些连接的 `accountId` 已经指向旧账户甚至已被删除的行。
- 账户被删除时必须清掉它的在线会话，否则 `saveState` 的 `UPDATE` 影响 0 行（静默丢进度）。`remove()`、游客最后一个 key 退出、key 转移时回收空游客，都必须在同一 SQLite 事务中清理 `auth_keys`、`oauth_links`、公会成员/会长与入会申请引用。
- 内部 `id` 与展示 `uid` 持久化高水位单调分配，删除后不重用；游客号量不再触发覆盖旧游客存档。遗留配置中的数字 UID/内部 ID 歧义必须通过 `id:N` / `uid:N` 明确，不得猜测提权对象。
- 账户合并迁移 key、OAuth 和待处理公会申请；相同公会关系可合并。若同平台 subject 或不同公会关系互相冲突，应 fail closed，不可静默丢失身份或公会关系。
- 同 key 的第二个窗口 join 时，旧连接收到 `reason:'elsewhere'`（不是 `account`）——
  这是"你自己在另一个窗口进了游戏"，客户端据此显示不同文案。
- **一个账户同时只有一个世界会话**（防"两个自己"），这条不变；变的是被顶掉的那一方
  能拿到准确原因并干净退回准备页。

**客户端：跨窗口广播（`js/account.js`）**
- 通道：`BroadcastChannel('florr-account')`，兜底 `localStorage['florr_auth_rev']` + `storage` 事件
  （storage 事件只在其它窗口触发，不会自激）。
- `login` / `register` / `logout` 成功后 `_publish()`；`refresh()` 只在身份指纹真的变了时发布
  （管理端改名 / 封禁也能同步出去）。
- 收到广播后**重新问服务端**（`refresh({silent:true})`），不采信消息内容 —— 以库为准。
  `silent` 防止 A 广播 -> B 刷新 -> B 再广播的来回弹。
- 身份指纹 `_identity()` = id | kind | isAdmin | banned | banPerm | banUntil | name。
- 应用结果：被封禁 -> 铺封禁整屏；名字变了 -> 刷准备页玩家名；账户 id 变了且本窗口在游戏里
  -> 退回准备页（服务端那边也已经踢了）。

**被接管/换身份时的准备页竞态（`UI._connectJoining` / `_connectSeq`）**
- `_connectShown` 只表示"准备页在等玩家点 Ready"。玩家点了 Ready、入服转场还在跑的这段时间，
  准备页正被 `irisOpen` 吃掉 —— 这时**不能**把它当"可复用"，否则退回准备页会复用一个正在消失的页面。
  所以拆出 `_connectJoining`：`returnToStartScreen` 用它判断要不要等转场收完再挂新的。
- `_connectSeq`：只有**最新一次** `showConnect` 有资格在结束时清 `_connectShown/_connectJoining`。
  旧的那次可能因为转场/后台节流晚到，它收尾时清标记会让"准备页明明在，却报告没显示"。
- `Transition._seq` 同理：遮罩与黑边是全局单例，旧动画晚到时**不能**调 `_hideVeil/_hideRing`，
  否则会把正在跑的新转场的底板一起抹掉。

### 6.6 公会与小隊（Guild / Squad）

**公会**（官方口径，见 wiki「Guilds」/「公会」）
- 落库：`guilds`（name / name_key / tag / tag_key 全唯一 + motd + leader_id）+ `guild_members`（`account_id` 是主键 = 一人一会）。
- 门槛：**已取名**（`nameLocked`）且 **等级 ≥ 50** 才能建会；管理员豁免（方便调试）。
  名字 3~13 字符（允许空格与 `-_`）、标签 2~4 个字母数字，**都不分大小写地唯一**。
- 权限：会长邀请 / 踢人 / 改公告 / 转让；会长还有成员时**不能退会**（`leader_cannot_leave`）；
  最后一个人退会 -> 公会解散（删行）；会长退会时若还有人，自动把会长交给最早入会的人。
- 接口：`/api/guild/{create,leave,invite,accept,decline,motd,transfer,kick,info}`，
  邀请放内存 `_guildInv`（10 分钟过期），摘要里随 `/api/auth` 下发 `guild` 与 `guildInvite`。
- 运行时（只有 Node 知道）：`server.js` 的 `locate()` 钩子给成员列表补「在线 + 所在地图」；
  `pokeGuildRef()` 在入会/退会/换会长/改公告后戳相关账户重拉摘要。
- 频道：`channel:'guild'` 的聊天**跨地图**投给同会所有人（`chatToGroup`）；
  指令 `/guild-create`、`/guild-invite`、`/guild-leave`、`/guild-motd`、`/guild-transfer-leader`、
  `/guild-kick`、`/guild-accept`、`/guild-decline` 全部在 `cmdGuildSquad()` 里权威处理
  （返回 true = 已消费，不再当聊天发出去）。
- 快照：`snap.gd = [{name,x,y}]`（同图会友，小地图蓝点）、`snap.players[].gt`（名牌旁的标签）。

**小队**（Squad）
- **不进库**：官方要求「同一张地图、在线」，本质是会话级状态，重启即散。
- 现代版本是**邀请制**（2025-10 后公开/私密被邀请取代），上限 **4 人**：
  `/squad-create`（自建单人队）、`/squad-invite <名>`、`/squad-accept`、`/squad-decline`、`/squad-leave`。
- 加入时校验：不同队、未满 4 人、**同一张地图**（`session.world` 相同）。
  掉线（`conn.onclose`）与主动退出（`t:'leave'`）都 `squadLeave()`；队长走了自动顺位。
- 频道：`channel:'squad'` 只投给同队会话；快照
  `snap.sq = {id, leader, pub, members:[{sid,name,x,y,hp,maxHp,dead,me,gt,leader}]}` 给 HUD 面板与粉点用
  （≤4 条，可忽略带宽）。`gt` = 该成员的公会标签（来源与 `players[].gt` 同一个 `guildOfAccount`）。
- **小队面板（官方 2026-12 截图实测，`css/style.css` 的 `.squad-panel` + `js/ui/guild-ui.js` 的 `_tickSquad`）**：
  - 官方**不是窗口**：不铺底、没有标题栏 / 公开徽标 / 队长标记 / 退队按钮（那些都是我们自造后被否掉的，
    离队用 `/squad-leave`）。官方截图里只有两种东西：自己的玩家状态框 + **队友行**（自己不再重复列一行）。
  - 队友行 = 白色左向方位三角（SVG polygon，静止朝左，`rotate(角度-180)`）+ 头像（调的是玩家状态框那一份
    `Player.drawFace`，远端视图不在视野里就用 `dead` 画静态脸）+ 黑名字胶囊（含血条填充）+ 胶囊正下方
    左对齐的青色公会标签 `[TAG]`。
  - 换算锚点：官方图标按钮彩色面 55 ↔ 我们 38（同一份 SVG），`k = 38/55 = 0.6909`。
    官方 头像外径 67→46、胶囊 208×38→144×26（填充内缩 6→4）、行距 105→72.5、名字字号 24→16、
    公会标签 21→14.5；首行头像顶在状态框下方 34px（状态框底 137 → 面板 `top:171px`）。
- **左上角玩家状态框同样按官方截图换算**（`js/ui.js` 的 `_PH`）：头像外径 60（画布 60，`R = face×0.4793`
  让圆+描边正好等于画布，否则头像和名字条之间会露一条缝）、名字胶囊 33 高 / 可见宽 184 /
  等级条 150×16.5 居中在下面、间距 2.8、两条底色都是官方实测的 `rgba(0,0,0,.9)`（不是 `#2b2b33`）、
  位置 `left:26px; top:71px`（头像左缘 = 齿轮按钮中心偏右 25px）。等级文字走官方键
  `UI/LevelBar/Level`（`Lvl {0}` / `{0}级`），悬停换 `UI/LevelBar/XP`；名牌第三行走 `UI/Flower/Level`。
- **小队邀请是粉底窗口**（`.sq-invwin`，`#sqInvite`）：标题 `UI/Squad/Invited1` + `Invited2`（邀请者：{0}）
  + `Invited/Join` / `Invited/Ignore` 两个按钮。以前那条屏幕下方的青色横幅已废弃。
- 掉落本来就是"地上谁都能捡"，所以官方那套「按队伍平均伤害算 loot 阈值」没有额外实现。

**永恒触角（sight 9 → camZoom 0.1）会让「醒着半径」涨到全图**：`viewR` 上行 8491px，
`activeR()` 几乎等于整张花园醒着（实测 660 只）→ 单步 96ms，而调度器是 `hz:60, maxSteps:3`
（一帧预算约 5.5ms）→ **权威模拟只跑到墙钟的 12~16%，所有按 tick 计的东西（装填/复活/冷却）
一起慢 6~8 倍**。表现就是"换排后两组花瓣十几秒不出现，卸下触角立刻回来"。
修法：`js/net/snapshot.js` 加 `MOB_ACTIVE_CAP = 3000`（醒/睡半径上限，含 PAD），
`activeR()` 与 `_isAwake()` 共用 `activeRFor()`；**快照裁剪 `_snapView()` 不设上限** ——
远处个体照发照画，只是不跑 AI（与"超出半径就休眠"的既有口径一致）。

**`reloadHold` 的放行拍会被上行去重吞掉**：拖动换卡时客户端只在"槽位签名变了"那一帧发
`loadout`（带 hold），0.22s 后动画结束置回 false，但签名没变就不再发 → 权威副本的
`reloadHold[i]` 永久 true → `_tickReload` 里 `age` 恒 0 → 该槽一片花瓣都不生成（"有时候"消失）。
修法：`RELOAD_HOLD_TICKS = 10`（0.4s，tick 口径）+ `Player._reloadHeld()`，连续冻结超过上限
就判定放行拍丢了、照常计时，等它真的变回 false 才重新武装。回归见 `dev/_test_light_stress.js`。
**回归**：`node dev/_test_guild.js`（29 项：建会/唯一性/邀请/权限/转让/解散 + 同平台只留一个绑定）、
`node dev/_test_squad.js`（14 项：两个真实 WS 会话的建队/邀请/接受/队内频道/公会频道/名牌标签）。

**自动组队（Auto-join squads）**：设置里的开关（`Settings.autoJoinSquads`）只上行"意愿"
（`{t:'squadauto', on}`，存 `state.autoSquad`），配对完全在服务端：每 60 tick 扫一次，
同图 + 双方都开着 + 距离 ≤ 260px + 等级差 ≤ 15（双方都 < 125 级）→ 直接建队（与 `/squad-invite`
同一张 `squads` 表、同一条 `squadLeave`）。自动加入的队伍带 `sq.auto = true`，成员离所有队友
超过 1400px 自动退出。

**换排（R）不重装、也不留洞**：客户端 `_tickReload` 判"这一格换了卡"必须按 **key + rarity**
而不是卡对象身份 —— 换排交换的是卡对象，按身份判会让整排装填清零、实体下架，
而服务端 `syncLoadout` 是按 `(key, rarity)` 复用旧对象的（它判成"没变"、照旧生成花瓣），
两边对不上就表现为"屏幕上那几格空着、世界里花瓣还在打人"。

**装填（reload）口径：卡面写多少就是多少，绝不额外加缓冲**（用户 2026-12 口径：
「reload 完全货不对板，Light 写 0.8s，计时 1s 多」）：
- 时长唯一入口 `Player.reloadTimeOf(card)` = `petalReloadOf(card)`（按稀有度取）**×** Reload 天赋倍率
  `talentReloadMul`（L1~L5 = 0.9 / 0.8 / 0.7 / 0.6 / 0.52）。断掉花瓣后重新生成实测 = 20 tick = 0.80s
  （Light/common）、Reload L1 = 0.72s、L5 = 0.42s。
- **没有"换卡缓冲"**：装上/换上一张卡的 `dur` 就是这张卡的 `reloadTimeOf`。曾经（远端 b4e217b）
  额外加过 `talentSwapDelay` 2.5s（Reload L1~L5 缩到 2.0~0.0s）→ Light 要等 3.3s，
  连 `dev/_test_light_stress.js` 的 B/C 都因此红（实测 83 tick vs 期望 20~30）。
- 悬浮框（`js/ui.js` `_showTip` 的 `reload`）**也走 `reloadTimeOf`** —— 点了 Reload 天赋，
  花瓣详情里的装填秒数立刻跟着变（以前读死 `petalReloadOf`，天赋点了数字不动 = "天赋没用"）。
  `type.reloadText` 只保留「+ X.Xs」的后半段（Pollen/Web 的滞留阶段、Shovel 的遁地阶段），
  前面的秒数一律由 `reloadTimeOf` 算，静态文案不再把稀有度/天赋盖掉。
- 回归：`node dev/_test_reload_timing.js`（权威侧 tick 实测 5 组）、`dev/_test_light_stress.js`。

**花瓣命中生物 = 击退，不是减速**（用户 2026-12 口径：「不该有打到后减速；低等级打同级有一点点击退，
等级越高越不明显；低等级打高等级还要大减益」）：
- `PetalFX._contactHit` 不再挂 `slowed`，改为给生物一次冲量
  `total = PETAL_KB_BASE(26) × KNOCKBACK_SHARE[生物稀有度][1] × jmass(1.8) × PETAL_KB_IMPACT(1.5)
  × kbBoost(√(wP/wM) 钳 0.2~1.5) × lvlK(1/(1+(level-1)×0.35)) ×（Heavy 再乘 HEAVY_KB_K 0.85）`，
  生物侧硬上限 `MOB_KB_MAX = 22.4px`；方向 = 花瓣的飞行方向（不是接触法线）。
- 实测量级（`node dev/_test_kb_table.js`）：common L1 22.4px(封顶) / L50 3.3 / L100 1.7；
  rare L1 22.4 / L50 0.6；legendary L1 8.0 / L50 0.3；mythic L1 4.9。
- `slowed` 状态仍登记在 `js/sim/status.js`（留给别的来源），但花瓣命中不再用它。
- 之前的「命中只减速、位置不动」是 `0b308d6` 那一版设的，已按用户口径改回。

**引力（花瓣吸附）范围 = `pullRange`，Magnetism 天赋【同时】加它**（用户 2026-12：「花瓣吸附没了
指的是引力」）：`pullRange = PETAL_PULL_BASE_RANGE(11.25) + PetalFX.bonus.pullRange + Magnetism(1000)`，
`pickupBonus` 照旧只加掉落拾取半径。合并（`b4e217b`）里把 Magnetism 改成只加拾取，
导致带磁力的号吸附范围从 ~1011px 掉回 11.25px → 观感就是引力没了，已恢复成两边都加。
实测：`node dev/_test_pullrange.js` → 无天赋 11.25 / Magnetism L1 1011.25（recompute 幂等）；
`node dev/_test_orbit_grav.js` 轨道半径仍 44.0。

**仓库（背包画廊）点击**：有空槽 → 飞 0.22s 进第一个空槽（主槽优先，满则副槽）。
全部卡槽占满（主 5 + 副 5）时**什么都不做**（只把按下的那张数量还回去，不播任何动画）——
以前会让卡"飞回背包按钮缩小渐隐"，用户口径「在仓库点花瓣直接飞回仓库按钮 = bug」。
拖拽路径的"原路飞回"保留（那是把卡拖出来又丢回去的取消反馈，语义不同）。
**一个账户在同一平台只留一个绑定**：`AccountStore.bindSubject()` 落库前先删掉这个账户在该 provider
上的其它行（= 换绑），`_migrate()` 启动时也按 `last_used` 收敛历史数据。
主键 `(provider, subject)` 只保证"一个第三方号不会被两个账户拿走"，反方向以前没人管。
## 7. 实体层

### 7.1 生命周期契约（`js/sim/exit.js`）

任何实体的出现与消失只有一条路：入场 Q 弹 + 渐显，退场放大 + 渐隐。
曲线参数私有在 `KINDS` 表，外部只读 `EntityFX.visual`。

```js
EntityFX.spawn(ent, kind);
EntityFX.tickEntity(ent, dt);   // 不进容器的实体
list.sweep(dt);                 // 容器内推进 + 唯一常规回收点
EntityFX.despawn(ent, opt);
EntityFX.done(ent);
EntityFX.draw(ctx, ent, paint);
EntityFX.hurt(ent, dur);
```

规则：

1. 禁止 `splice / pop / filter / length = 0` 直接删实体；普通数组的过滤判据只能是 `EntityFX.done`。
2. 场地实体与客户端镜像容器用 `createEntitySet`，内部数组封闭，不提供删除接口。
3. 红闪只走 `EntityFX.hurt / hurtAlpha / drawHurt`。
   实体上的 `fx` 是 `visual()` 的每帧缓存，花瓣特效状态只能放 `fxState`。
4. 渲染只读 `visual()` 或直接用 `EntityFX.draw`，不自行乘入场/退场曲线。
5. 退场计时每帧推进；快照中消失的实体必须补 `despawn`。
6. 可复活的实体用 `createEntitySet.reclaim` 取消离场并重新入场。

例外：

- 主角不在容器里，但 Q 弹、红闪、计时共用引擎。
- Hornet 尾针是母体子实体，id 为 `父 netId + ':missile:' + 序号`，不进世界人口表。
  **发射前后是同一个实体对象**（只切 `flight` 标记）：血量 / 红闪 / age / 入场进度全部连续，
  发射时不会重置 HP，也不会"先删一个再建一个"。
- 尾针【两端各自只有一个】：服务端由 `MobFX.tick` 惰性创建（`init` 不再预生成），
  客户端只镜像快照里的 `hornetMissile`，绝不自己造占位对象。
  发射瞬间客户端在 `_applyProjectiles` 里【收养】挂载态那个对象（`parentId` → `hornetMissile`），
  从挂载过渡到飞行还是同一份对象。快照里没有 `hornetMissile` 时立刻把引用清空（否则 F3 会留一个
  静止的幽灵碰撞箱）。
- 挂载态位置 / 朝向只由 `MobFX.hornetTailPoint(mob, size)` 给出：绘制、F3、受击判定三处共用，
  不许再用 `mob.facing + π` 之类的猜测角度。
- 尾针挂点 `dx/dy/size` 一律按 **drawSize 的固定裁剪框**（`cropRatio × viewBox`）归一化，
  不是内容包围盒（用内容包围盒会把挂点放大 20%+）。`HORNET_TAIL_FALLBACK` 必须与
  `prepareAssets` 解析出来的那组数**完全一致**（0.2783 / 45° / 0.2645），
  否则素材就绪前后会出现"第一枚正常、之后变小又跑位"。
- 尾针的入场 / 退场 / 红闪读它自己的 `EntityFX.visual()`（挂载态也是），父实体只提供一个透明度倍率。

### 7.2 花瓣实体

- `Player.petals` 保存本世代实体；死亡的独立子体保留到复活，权威侧靠它推进
  `respawnT / holdRespawn`，客户端靠它等待快照复活。
- 退场中的实体在 `player.petalExit`，只由它计时与绘制；`Player.update` 每帧 `sweep`
  （远端玩家那一份在 `_syncMirrorPetals` 里，同一个 `sweep`）。
- 快照按 `(slot, sub)` **分组**匹配（`_netPetalGroups` + `_netPetalFor`）：
  `gen` 只做平手裁决，**不改写实体的 `gen`**。真正的身份 =（槽位, 子序号）+ 是否已脱轨 + 位置最近。
  · 世代号是两端各自的计数器，会差一拍；用 `gen` 当唯一键就会出现"在轨的那片被喂成飞行体的坐标"
    —— 表现就是导弹乱飞 / 飞到半路停住 / 凭空多一个。
  · 脱轨是**单向**的：在轨实体可以认领飞行记录（随后被单向提升为飞行体），
    飞行实体【只认飞行记录】（服务端新造的在轨实体必须留给新实体）。
- 花瓣实体只有一个工厂 `Player._spawnPetalBody`；插值/朝向只有一段 `_tickNetPetalBodies`。
  **本地玩家与远端玩家共用这两段**，远端只是"实体集合由快照记录决定"（`_mirrorNetPetalBodies`），
  不许再写第二套远端花瓣表 / 第二套插值。
- 【插值口径】`Player._netLerp`：**在两份已知快照之间插值**（不是"朝最新点追"）。
  · 每片花瓣存两份样本 `nA/nB = {t, ox, oy}`，`ox/oy` 是**相对玩家权威位置**的偏移
    （`netSelf`，同一份快照里的 `player.x/y`）。渲染 = `this.x + 偏移`，
    所以客户端预测怎么跑，花瓣环都牢牢跟住花心，不会"拖着走"。
  · 渲染时刻 `rt = simT - NET_PETAL_LAG`，`NET_PETAL_LAG = SNAP_DT`（**必须正好一份**：
    小于一份会在两份之间提前停住；大于一份 rt 落到上一份之前、k 恒为 0 —— 实测 2 份时
    25% 的步数是 0 位移）。`k = (rt - nA.t) / (nB.t - nA.t)`，**夹在 [0,1]，绝不外推**。
    外推沿切线冲出去、下一份快照再拉回弧上 = 半径方向来回抖（"花瓣一直在抖"的根因）。
  · 时间基准必须是 **`simT`（模拟时钟，每步 +dt）**，不能用 `performance.now()`：
    固定步长累加器会在同一渲染帧里连跑 2~3 步，那几步的墙钟完全相同 -> 插值不前进，
    一半步数 0 位移、下一帧补两步（实测 30% 的步数位移为 0、44 次反向）。
    改用 simT 后：0 次 0 位移、0 次反向、角度步长变异系数 1.23 -> 0.35。
  · 远端玩家（`Game._tickRemotePlayers` 的 `v.bt/bdur`）与投射物用**同一口径**。
- 【/speed 与 /rot-speed 是玩家属性，服务端权威】`p.speedMult` / `p.rotScale`。
  客户端只负责"立刻生效给反馈"，同时 `send('/speed n')` 上行；服务端在 `_handleCommand`
  里改权威副本的同一个字段。**只改本地 = 客户端跑得快、服务端按旧速度算 -> 反复拽回（一卡一卡）**。
  `_resetPlayer` 要把两者归位到 1（新会话的服务端玩家是默认值）。
- 【阵型整簇是刚体】`_isFormBody(b)`（= 有 `formOff/formArcBase` 且 `type.formation`）的子体：
  · `selfRot` 恒为 0，**各自不许再自转**（各转各的 = 相对布局每秒漂移 = 整簇外观一直在变形）；
  · 整簇共用一个自转角 `b.formSpin`（`Player._formSpinStep`，每簇每帧推进一次），
    布局偏移与绘制朝向【一起】加它 —— 刚体旋转，卡面那一坨的形状恒定；
  · 绘制朝向由服务端算好后随快照下发（`o.dr` -> `b.netDrawRot`），客户端**不再**用
    "整簇中心方位 + 固定偏移"自己还原（那样拿不到簇自转，子体朝向会和位置错开）。
    该角度是 25Hz 下发的，客户端要**按最短弧平滑跟随**（`lerpAngle`，时间常数 0.015s），
    直接赋值会让整簇每 40ms 跳一下（看着像低刷新率）。
- 联机时**客户端不预测脱轨**（`_syncPetals` 里 `!this.netPetals` 才跑 `PetalFX.detach`）：
  本地也脱轨一次就会凭空多出一枚服务端不存在的导弹（一枚在飞、一枚冻住）。
  卡面重装由 `_onNetDetach` 在快照 `st=0 -> 1` 那一刻触发，规则与本地预测完全相同。
- 快照 `_snapPetals` 除位置/速度外还下发实体形态：`st`（已脱轨）、`sm`（自走型/月石）、
  `an`（落位型/Wax）、`cr`（碰撞圆）、`as`（绘制直径）、`sr`（自转角速度）、
  `dr`（阵型整簇的绘制朝向，非阵型为 null）。
  少了它们，远端玩家的月石只有默认花瓣大小、导弹飞出去也不转向。对象是复用的，每个键都要显式赋值。
- 客户端只生成服务端确实有的实体（`_netSlotHasLive`）；连续认领不到记录的实体（age > 0.25s）
  必须走通用退场下架 —— 否则会冻在最后一帧挂在场上（"停住卡住了 / 多一个"）。
- 【死亡记录必须能被认领】：`_snapPetals` 补的 dead 占位记录不带位置（x/y = 0），
  认领时不能按"距离 Infinity"参与比较（永远选不中）—— 那会让已碎的实体被当成孤儿直接回收，
  `_killPetalBody` 不执行 → 卡面装填不重置 → 表现是"没有装填动画，阴影直接消失"。
  活记录优先，全部挑不到时兜底取死亡记录。
- `_snapPetals` 必须为"有卡但无实体"的槽补 dead 记录，否则客户端会留下不参与伤害的幽灵花瓣。
  多体卡的实体数只认 `CardRenderer.lightSubCount(type, rarity)`（= `type.subCount[rarity] || 1`）；
  `server.js` 里那份桩必须与 `js/cards.js` **同义**，否则 Node 服务端一个实体都不生成。
- 【自转】`Player._petalSelfRate(b)`：`b.selfRate`（生成时算一次）优先；
  否则 `type.selfSpin` **非 0** 时用它；再否则 `TAU / PETAL_SELF_TURN_T - 公转速度`。
  `PETAL_SELF_TURN_T = 3`：**所有没声明 selfSpin 的花瓣默认 3 秒一圈**
  （绘制角 = 公转角 + selfRot，所以 selfRate 是负数，绝对值小于公转，两者相加才是 3s）。
  声明了 selfSpin 的（Wing = 每秒 2 圈）用它。`orientOutward` / 落位实体 / 阵型子体
  的朝向由别的规则给出，不走这条。
  数据层统一写 `selfSpin: tr.selfSpin || 0`，所以 **0 必须当成"没声明"** ——
  把 0 当显式速率直接返回，会让所有没声明 selfSpin 的花瓣自转恒为 0（"有些花瓣根本不转"）。
- 【服务端碰撞轮廓的来源】`Mob._ensureShape` 优先读 `.crb`；没有 `.crb` 的物种走
  `SpriteStore.contour`。**Node 服务端的 SpriteStore 是桩，但必须能从
  `assets/data/mob-shapes.js`（离线矢量外形，WORLD_SCRIPTS 已加载）算出轮廓** ——
  桩里 `contour()` 直接 return null 的话，所有没有 `.crb` 的物种（蚂蚁全家 5/6/7）
  在服务端 `shape` 恒为 null：花瓣打不到它们、它们也打不到玩家
  （"Soldier Ant 和玩家没有伤害"）。桩的 `ready(key)` 也要对 MOB_SHAPES 里的键返回 true，
  否则 `_ensureShape` 不会选 `mob<id>_body`（蚂蚁的程序化身体）那条素材键。
- 【投射物命中必须扫掠】`_combatTickFor` 里花瓣/玩家 vs 投射物用 `_segNearDist`
  （上一 tick 位置 -> 当前位置的线段到圆心最近距离）。绒球一个 tick 走 ~12px、
  半径只有 ~4px，只判"当前位置是否重叠"会直接穿过去（"没有碰撞箱、不结算伤害"）。
  尾针同理。
- 【能不能挨打】只有一个判据：`PetalFX.canBeHit(body)`（= `!type.noHealth`）。
  生物体伤、Hornet 尾针（挂载态与飞行态两段）、Pollen 弹等**所有外部伤害入口都只问它**，
  不许各自拼 `noDamage / noPush / noHealth` 的组合 —— 漏一处就是"Basil 被尾针打碎"。
- 【花瓣自动锁敌（吸附）】`Player._syncPetals` 的吸附段，**所有花瓣都参与**（不再只限 sticky）：
  · 触发 = 花瓣【表面】到生物【碰撞轮廓边缘】的距离 ≤ `player.pullRange`（默认 22.5px）。
    `mobShapeNearest(m, x, y).dist` 是【花瓣中心】到轮廓的距离，必须再减掉花瓣自己的
    碰撞半径（`b.cr || PETAL_R`）—— 不减的话大花瓣中心永远离边缘很远，只有重合才判得到。
  · 吸住后落点 = 轮廓最近点 + 外法线×轻微嵌入，弹簧刚度 ×`PETAL_PULL_K`（吸上就难回来），
    持续贴脸 -> 每 tick 结算伤害 + 刷新 `slowed`（不产生任何位移）。
  · 脱钩只有两条：① 与【正常轨道目标】的距离 > `4 × pullRange`（弹回轨道，并进 0.5s 冷却）；
    ② 生物已死 / 已离开 `pullR` 范围。**没有"吸附超时"**（用户口径是持续吸引）。
  · 落位实体（Wax）与阵型子体（`_isFormBody`）不参与：位置被布局锁死，拉了会散架。
  · `mobShapeNearest` 会补一次 `_ensureShape()`：轮廓是懒建的，没建就拿不到距离 -> 永远吸不上。
- Shovel（铲子）＝ 不参与任何实体碰撞/结算（同 Basil：noDamage/noHealth/noPush/noKnockback/overMobs），
  唯一效果是【遁地】：`PETAL_TRAITS.shovel.burrow = { mode: 'detect', dur: 2 }`，
  装填完成且处于 detect 模式时由 `Player._startBurrow(dur)` 触发（客户端/服务端同一份逻辑）：
  · 所有花瓣实体走通用退场下架，装填冻结清零，`_endBurrow()` 后全部从 0 重新装填；
  · `player.stealth = true`：`Mob.canSee/canChase/_pickTarget` 全部忽略它（仇恨表不清，出来继续追），
    `sysPush` 的玩家推挤、`_combatTick` 的花朵体伤与尾针命中全部跳过；
  · 表现：本体不画，只留 `Player.drawBurrowShadow()` —— 与本体同尺寸的**纯色半透明圆**
    （无渐变、无描边；画在瓦片之上、所有实体之下）＋ 起土粒子
    （颜色 = 起手瞬间画布上脚下的地面像素，见 `Game._groundColorAt`）；
  · 移速：与踩到 foliage/seaweed/vine 同一档减速（`SLOW_TILE_SPEED`，见 `Player.update`）。

### 7.3 碰撞与伤害

- 【谁和谁有碰撞箱】按实体类型定死，别在调用方加特判：
  · 玩家 ↔ 玩家：**没有**（花朵可以互相穿过；互相顶开只会让两端的预测位置打架）。
  · 玩家 ↔ 自走型实体（月石 `selfMove`）：**没有**（玩家走过去，也不能把它顶走）。
    判据是数据字段 `selfMove`，不是"哪种花瓣"。
  · 玩家 ↔ 落位型实体（Wax，`shape`/`shapePoly`）：有，走同一个 `physicsPushOnMap`。
  · 其余（玩家↔生物、生物↔生物、生物↔Wax）全部走 `physicsPush` / `physicsPushMob`。
- **【伤害判定必须带接触皮肤】**：`_pairHit(a, b, pad)` 的 `pad` 把双方等效半径一起撑大。
  原因：`physicsPush` 把重叠【完全】消掉（`pa + pb = depth`），而 `sysPush` 在 `sysCombat`
  **之前**跑 —— 用 `pad = 0` 判伤害，看到的永远是"刚好相切 → depth 0 → 不相交"，
  于是只有深到推不开（顶墙 / 被别的实体卡住）的那一下才结算，
  表现就是"生物要贴到召唤物中心才掉血"。
  · 花瓣：`PETAL_CONTACT_SKIN`（保留 2.2px 穿透）
  · 花朵本体：`mobHitTest(m, p.x, p.y, p.r + 0.5)`
  · 召唤物 ↔ 生物：`_pairHit(s, m, MOB_CONTACT_SKIN)`（1.5px）
  物理推挤本身仍然 `pad = 0`（推到相切为止），不要顺手也加上皮肤。
- `Mob._ensureShape()` 是碰撞轮廓唯一建立入口，键为 `'mob' + (artSvg || svg)`。
- 生物的硬编码碰撞箱在 `assets/custom/crbs/mobs/*.crb`，由 `tools/gen_mob_crb.py` 从 SVG 矢量几何生成：
  参与碰撞的是 `BODY_PARTS[id]` 列出的【填充路径颜色】，
  外加"与身体同 `d` 的 `fill="none"` 描边"（按 `stroke-width/2` 向外扩），
  触角 / 腿 / 尾针（不与身体同 d 的细线）不参与。
  坐标口径 = 运行时固定裁剪框（`_cropRatio` 以瓢虫图案包围盒标定）+ `MOB_PIVOT` 轴心位移，
  所以"画多大就判多大"。
  · 瓢虫 `3`：红壳 `#eb4034` + **黑色头部 `#0e0e0e`/`#111`**（旧版只取红壳，头部凹进一块）
  + **红描边圈**（独立素材 `assets/custom/entities/3_ring.svg`，运行时按 `LADYBUG_RING_RECT`
  拉伸叠在本体上；工具里用 `RING_LAYERS` 把它并入凸包，否则可见红圈比判定大一圈）；
  · 蜜蜂 `4` / 大黄蜂 `27`：黄色身体 + **身体自己的 4.167 描边**（旧版把描边当成触角删掉，碰撞箱小一圈）。
- 【路径解析的坑】`tools/fit_mob_viewbox.py` 的 `path_points` 必须实现 **T/S 平滑曲线**：
  `T = 平滑二次贝塞尔`（控制点是上一段 Q/T 控制点关于当前点的镜像）、
  `S = 平滑三次贝塞尔`（第一控制点同理）。瓢虫描边圈、蚂蚁/蜈蚣身体全是用 `T` 串起来的
  90° 大弧 —— 旧实现把 `T` 当"直线端点"（不采样、不反射），弧段中段只剩空档，
  碰撞箱就会"缺一块"（瓢虫后方）。改完必须重跑 `gen_mob_crb.py` 重新生成所有 `.crb`。
- 多节生物头节 `12_h`、身体节 `12_b` 各用本节贴图，不回落整条外形。
- 多节生物【节数】按稀有度递减（`MOB_TRAITS.centipede.segCount`），平均：
  common 11.5 / unusual 11 / rare 9.5（**rare 及以下固定**）→ epic 8.5 / legendary 7.5 /
  mythic 7 / ultra 6 / super 5 / eternal 5（高段整体比首版上浮约 30%，单调不回升）。
  高等级体节更大、长链极易卡墙，所以越高级越短；自然生成的 45~60 节超长个体仍然只有 common 有 0.3% 概率。
- 【禁止生成在墙体内】：所有自然生成都过 `LocalServer._canSpawnAt(x, y, r)` ——
  `mobBlockedAt`（减速瓦片 = 生物的墙）+ `canStandAt`（半径内不压瓦片碰撞多边形），
  半径取 `min(r, MOB_WALK_LIMIT_R)`（未建轮廓时 r 是视觉外接半径，会大出一大截）。
  蜈蚣是**逐节判**：某一节要落的位置站不住就【就地截断】，后面的节不再生成；
  头节本身在墙里则整条不生成（`_spawnChain` 返回 0，`_spawnInZone` 返回 false）。
- 多节生物【出生摆位】与 `_solveChain` 读同一个半径口径 `_chainRad`（`rMean`）+ 文件头常量
  `CHAIN_GLUE = 0.72`（< 1：相邻两节【重叠】，整条连成一条；取 1.0 就是"一串分开的珠子"）。
  出生时素材可能还没加载（`rMean` 算不出来），间距只能退回 `r` 估（偏大 20%+）；
  `_spawnChain` 因此把链头挂进 `_chainSettle`，素材就绪后由 `_settleChains` 用同一套解算
  **重摆一次**（每步最多 6 条）。少了这一步：远处的链会一直"一节一节散着"，
  直到玩家走近、链头进入视野被解算，才啪一下合拢。
- 物种可选手写 `MOB_TRAITS[slug].collider = { type:'circle', k }`。
- 蜘蛛轮廓从删除 8 条腿后的身体素材提取。
- `Mob.walkR / walkSize / walkHull` 只用于墙体与禁行地形；伤害、推挤、花瓣命中用 `r / shape / collSize`。
- **花瓣 ↔ 生物【有直接物理碰撞】**（用户 2026-12 口径：除了 Glass 与不可破坏花瓣，
  其它花瓣都该和生物直接发生物理碰撞；目前这条耦合【不动角速度】——公转/自转速率一点不变，
  官方那边那层耦合要等小扁豆 Lentil 的吸引力一起做）。**唯一实现 = `petalMobPush(b, m, side, hit)`
  （`js/sim/physics.js`）**，它是 `physicsPush` 的花瓣版：同一个几何（`entityHitMob`，
  与伤害结算同一入口）、同一套反质量份额、同一个法线约定；差异只有 `js/sim/constants.js`
  里那四个响应常量，**不在别处保留任何碰撞数学**（曾在 `combat.js` / `player.js` 各写过一份
  副本，已被否掉 —— 那就是"第二套碰撞"）。
  · 两个调用点、同一个函数：生物一侧 `side='mob'`（`LocalServer` 的接触结算里调，生物只有
    服务端能动）、花瓣一侧 `side='petal'`（`Player._separatePetalFromMobs` 只是遍历 nearMobs
    的壳）。两侧各自算一次 = 完整的一对多体碰撞。
  · 响应参数：保留 `PETAL_CONTACT_SKIN`(2.2px) 穿透、位移比例 `PETAL_SEP_K`(0.6)、
    生物一侧单帧位移封顶 `PETAL_SEP_CAP`(16px)、`_chainLocked` 的链节份额 0（它的位置每步末
    由 `_solveChains` 按轨迹重摆）、花瓣一侧法线速度按 `PETAL_BOUNCE`(0.45) 反弹、切向保留。
  · **口径闸门只有一处**（同在 `petalMobPush` 里）：`PetalFX.canBeHit(b)`（= `!type.noHealth`）
    为假 → Glass / Basil / Shovel 两侧都穿过；`type.polyBody`（= `PETAL_TRAITS[slug].wax`）
    → Wax 由 `sysPush` 4b 段的 `physicsPush` 做硬阻挡，一个实体只进一套体系；
    `b.noCollide`（落地后的网）是场地不算实体。不要各自拼 `noPush`/`noHealth`、也不要再判断
    "有没有 `shape`"。
  · 击退/揉搓仍不在这里：命中只挂 `slowed`（Heavy 唯一例外，会把生物拍开）。
  · 回归：`node dev/_test_petal_collide.js`（24 项，含"combat.js 不再自带分离函数"）。
- `PETAL_TRAITS[slug].solid` 那套"有的花瓣挡得住、有的穿过去"的分派已彻底删除：
  所有花瓣同一口径（除了上面那三个穿透型）。
- **脱轨 / 滞留中的花瓣同样走物理 + 引力**（`b.stationary` 分支：Peas / Missile / Web / Pollen）——
  用户口径：「这个应该走物理」+「物理不代表没有引力，你注意一下」。
  · 引力只有一份实现 `Player._petalGravAccel(b, mobs)`（返回加速度，源点 = 生物轮廓最近点，
    封顶 `PETAL_GRAV_MAX_ACC`，落位 Wax `b.anchor` 与阵型子体不参与）；轨道花瓣直接用它算合加速度，
    脱轨/滞留花瓣用 `Player._addPetalGravity(b, mobs, dtc)` 把它加到速度上（同一质量口径
    `PETAL_SPRING_MASS`、同样受 `PETAL_MAX_SPEED` 限速）。
  · 位移积分之后调同一个 `_separatePetalFromMobs`（Glass / 不可破坏照旧穿透；落地后的网
    `b.noCollide` 是场地不算实体）。
  · `b.nToX != null` 的那条（联机时脱轨花瓣的位置由服务端权威插值）不再重复施加力与分离 ——
    权威端跑的是同一段代码，客户端只跟插值。
- 花瓣吸附对所有花瓣生效（不再限 `solid`）。
- 召唤物（Ant Egg）与普通生物同一口径：生成时立刻 `_ensureShape()` 建轮廓，
  不等下一次 `sysMobs`（否则首帧只有外接圆、F3 也没有碰撞箱）。
- 实体对撞只有一条路：`sysPush` 里玩家↔生物用 `physicsPushMob`、生物↔生物用网格里的
  `physicsPush` —— 召唤物就是普通生物，没有任何专属的碰撞/分离代码。
  接触伤害只在 `_combatTick` 结算（与花瓣/花朵本体同处），按【阵营】判定：
  同阵营不结算，玩家阵营↔敌对才双向掉血（`_dmg` + `_hitMob`）。
- 仇恨按【谁打的】记账：`_hitMob(m, dmg, src)` 的 src 缺省是玩家，召唤物互欧时传真实来源；
  `noteThreat` 另有"同阵营不记仇"的通用规则（召唤物绝不恨自己的主人）。
- 结构能力字段（`PETAL_TRAITS` → `type` 字段）：
  `noPush`（没有碰撞箱，穿透生物、不做分离）、`noKnockback`（不传击退）、
  `noHealth`（没血量，不初始化 hp、不挨打、不磨损）、`overMobs`（图层高于生物，
  由 `Player.drawOverMobs` 在生物之后补画）。Glass / Basil 四个都开。
- `stats.interval`（Glass）= 同一片实体两次伤害之间的最短间隔，计在实体的 `b.intervalT`；
  与 reload（卡什么时候重新长出一片）是两个独立概念，不要混用。
- 召唤物的"跟着主人"是【属性】不是专属 AI：`MOB_TRAITS.soldier_ant.follow =
  { start, stop }`（两个阀值做迟滞）+ 服务端只把 `mob.followEnt` 指向玩家，
  行为在通用 `wander` AI 的 `_util.follow` 里（任何生物都能配）。
  Soldier Ant 的 AI 与蜘蛛完全相同（通用游走：追击 -> 逃离 -> 跟随 -> 随机游走），
  只有移速数据与外观不同 —— 不要再给它写第二个状态机。
- Soldier Ant 兵蚁是【已实装的自然生成物种】（不再只是召唤物），四件事都走数据/同一套体系：
  · 数值：`MOB_RARITY_OVERRIDES[7]` 整表（hp/dmg/armor/exp，官方 Wiki 口径，Common 100/10/1/1 …）
  · 掉落：`MOB_DROP_ITEMS.soldier_ant = ['clover','glass']`，两张【各自独立】的分布表在
    `MOB_DROP_TABLE_ITEM.clover` / `.glass`（行 = 生物稀有度，列 = 花瓣稀有度，空格子 = 这一档不掉）
  · 生成：`SPAWNABLE_MOB_SLUGS` 收录 `soldier_ant`；TMJ 里的旧名 `ant_soldier` 由
    `MOB_SPAWN_ALIASES` 归一 —— 没有别名表会被当成"未实装物种"静默跳过（表现就是地图里一只都没有）
  · 阵营：Hostile → 看见玩家就追（与蜘蛛同一条 hostile 判定）；野生个体没有 `followEnt`，
    所以 `_util.follow` 天然不生效。跟随是属性，不需要第二个物种、也不需要第二套 AI。
  · 碰撞箱：只算【两个圆形体节】，翅膀与两只小牙不算。与蜘蛛同一条管线：
    `Mob._ensureShape` 的 bodyKey = `mob7_body`，矢量轮廓离线预计算在 `assets/data/mob-shapes.js`
    的 `'7_body'`（`tools/gen_ant_body_shape.py`：fill="#eee" = 翅膀、fill="none" = 小牙，
    一并排除，其余身体 path 的点一起取凸包）。
  · 外观分层（`js/render/ant-art.js` + `MobFX.register(slug)`）：按【原文档顺序】切成
    底层身体 / 中层（翅膀 + 小牙）/ 顶层身体三层（素材里腹部本来就压在翅膀上，顺序不能改），
    每层一张同 viewBox 的图叠画；摆动 = 每个部件绕【自己的起笔点】旋转 sin 相位，
    每秒 1.5 个来回（`AntArt.HZ = 1.5`，翅膀 ≈ 1.5°、小牙 ≈ 2.9° —— 用户口径：原幅度的 1/6）。
    叠加层由通用钩子 `MobFX.drawOver`（`mob.js` 在本体画完后调一次）分发，引擎不认识具体物种。
- Worker Ant 工蚁（id 6）= 兵蚁的同一套东西，差异全在数据：
  `MOB_RARITY_OVERRIDES[6]`（60/10/1/1 … 1574640000/65610/583/9345409）、
  `MOB_TRAITS.worker_ant = { speed:'player' }`（与兵蚁同一移速口径）、
  registry 的 `type = Neutral` → 中立：不主动追人、挨打才反击（与稀有瓢虫同一档）；
  掉落 `['leaf','magic_leaf','corn']`；碰撞箱 = 两个体节（`assets/data/mob-shapes.js` 的 `'6_body'`）；
  小牙摆动与兵蚁同频同幅（`AntArt.SPECIES.worker_ant` 只是换了一份素材）。
- Baby Ant 幼蚁（id 5）= 同上，但 `type = Passive`（永不主动生成仇恨）、
  `MOB_RARITY_OVERRIDES[5]`（25/10/1/1 … 656100000/65610/583/19893553）、
  掉落 `['light','leaf','magic_leaf','rice']`（Light 走官方通用表），
  碰撞箱 = **一个**体节（`'5_body'`）—— 生成脚本对体节数量不做假设，有几条身体 path 就取几条。
  体型按【主体球】对齐同级 Worker 的较大体节：`MOB_TRAITS.baby_ant.sizeScale = 0.8465`
  （素材归一化球径 Baby 0.8678 / Worker 大球 0.7346）。
- **蚂蚁家族整体小一档**：`MOB_TRAITS.<ant>.sizeTier = -1`（worker / baby / soldier / queen），
  `Mob` 构造里 `sizeTier` 换算成 `MOB_DIAM_STEP^tier`（≈0.708），绘制与碰撞同步缩放。
  用档位而不是手写小数：它直接对齐稀有度表，改表时不会脱节。蚁穴 / 蚁卵是结构物，不下移。
- 阵营：玩家本体 `Player.faction = 'player'`（召唤物同阵营）。`Mob.noteThreat` 用阵营判敌我，
  没有这个字段时玩家会被当成 `'enemy'`（= 与所有野生生物同阵营），于是**中立生物（工蚁 /
  Rare+ 瓢虫）挨打永远不记仇**，只有主动敌对型才会追 —— 这是"工蚁像是被动"的根因。
- 花瓣 → 生物**【没有击退】**：官方的命中是减速。所有花瓣同一口径、与稀有度/等级/血量/速度无关：
  挂 `slowed` 状态（`MOB_SLOW_ON_HIT_MUL` = 0.5x、`MOB_SLOW_ON_HIT_TICKS` = 15 = 0.6s，命中即刷新），
  生物的移速只由 AI + `StatusFX.speedMul` 决定，位置一个像素都不许被花瓣推动。
  · 旧口径（撞击质量 `PETAL_KB_MASS_LEGENDARY` × 稀有度份额 `KNOCKBACK_SHARE` × `kbBoost`
    × 等级衰减 `KB_LEVEL_FALLOFF` + `MOB_KB_MAX` 钳制）已作废，常量只留在 `sim/constants.js`
    里给注释用，`PetalFX.onHit` 不再算位移。
  【生物击退硬上限】`MOB_KB_MAX = 22.4`（px 总位移）仍生效，但只约束**生物 vs 玩家本体**的互撞
  （`combat.js` 的那一对 `applyKnockback`），不随稀有度/等级/装备变化；
  玩家本体不吃这个上限。低等级生物不再被一撞飞出好几个身位。
- 脱战只有一条规则：`Mob.canChase(ent)` = 距离 ≤ `sightR × MOB_DEAGGRO_K`（=2）且视线不被墙挡；
  `topThreat()` 用它逐条筛仇恨表。超范围的目标【只在本帧失效】，仇恨记录永不抹除 ——
  超范围时自动改选范围内下一个有效目标，没有有效目标就返回 null 让 AI 游走；
  目标回到范围内会自动恢复追击。视线采样统一在 `Mob._losBlocked`（0.15s 缓存），
  `canSee`（1×）/`canChase`（2×）/`wallBlocked` 共用同一份结果。
- Ant Egg 蚁卵（生物，id 40，与同名花瓣是两个东西）：障碍型 + `immovable`（重量 Infinity、
  不吃击退/推挤，`speed: 0` 据此判 `obstacle`），固定在原地；掉落花瓣 Ant Egg（官方通用表）。
  `immovable` 的实现在 `Mob.update`：**不跑 `moveEntity`**，速度/击退全部清零。
  只靠重量 Infinity 不够 —— 地形解算（`map.move/moveShape`）在实体压住墙体时会把它推出去，
  那正是"蚁穴/蚁卵偶尔会动"的来源。新增障碍型物种只要声明 `immovable: true` 就自动锁死。
  被击碎时 50% 原地生成【同级】Baby Ant（`mob.avenger`）：通用 `chase` 优先选中它并
  **忽略距离**（仍受墙阻挡），仇恨永不转移；玩家死亡后清空 `avenger`，变回正常被动。
  复仇幼蚁的追击速度 = Soldier Ant（同为 `speed:'player'`）。
- Queen Ant 蚁后（id 8）：AI 与 Soldier Ant 相同（`MobAI.register('queen_ant')` 复用 wander），
  差别只有属性 `queen = { minRarity:'rare', max:7, eggCd:1.5, hatch:1.0 }`：Rare+ 在执行 AI 的
  同时统计自己 `brood` 里的存活数，< 7 就停下写一次 `queenEggReq`（间隔 ≥1.5s）。
  生成/孵化全在服务端：`_queenAntTick` → `_spawnQueenEgg`（低一级、无敌、走通用实体接口）
  → 1s 后 `_hatchQueenEgg`（`despawn` 蚁卵原地放同级 Soldier Ant，存活数不变）。
  外观/碰撞：也进 `AntArt.SPECIES`（`queen_ant: '8'`）→ 翅膀与小牙和兵蚁一样摆动；
  碰撞箱 `assets/custom/crbs/mobs/8.crb` 只含 3 个体节（`BODY_PARTS['8'] = ['#454545','#555']`），
  **翅膀与小牙不参与**。体型 `sizeScale = 1.369`：以"头部第一节圆"对齐兵蚁同级头部
  （素材头径 40.83/84.361 vs 兵蚁 29.17/44.027），否则整只蚁后比兵蚁还小。
- Ant Hole 蚁穴（id 9）：障碍型（`speed:0` + `immovable`）固定不动；数值走
  `MOB_RARITY_OVERRIDES[9]`。产卵参数全在 `MOB_TRAITS.ant_hole.hole`：
  `init` 开局铺 6 只（3 幼蚁 / 2 工蚁 / 1 兵蚁），`pool` 是整局 40 只的构成
  （5 幼蚁 / 8 工蚁 / 26 兵蚁 / 1 蚁后）—— 抽干即停，所以总量与占比恒定；
  每掉 `step`（7%）生命由 `_antHoleHurt` 补一批 3 只，抽取权重前期偏向幼蚁/工蚁
  （兵蚁后置），蚁后在生命 < `queenAt`（40%）时随某一批额外出现一次。
  受击时属于它的工蚁全部 `hostility='hostile'`（AI 与兵蚁一致）。
  `MOB_TRAITS.ant_hole.passWith` = 蚂蚁家族：`sysPush` 的 `_passThrough` 跳过这类配对的推挤，
  蚂蚁可以随意踩在蚁穴上。
  **掉落**：`MOB_DROP_ITEMS.ant_hole = ['soil','shovel']`，两张专属分布表在
  `MOB_DROP_TABLE_MOB.ant_hole`（官方 Wiki 的 Soil / Shovel 两个页签，逐档抄录）。
  走 `rollMobDrops` 通用掷骰，所以图鉴悬浮框（`mobDropRows`）与地面掉落同源。
  **生成**：蚁穴是【全图物种】，不是蚂蚁区专属 —— 它写在 `MOB_GROUPS.garden` 里
  （`['ant_hole', 0.05]`，与地图里那条专属权重同口径）。garden.tmj 的 41 个生成区里
  只有 1 个写了 `ant_hole:0.05`，其余 32 个写的是组名 `garden`；组表是唯一的分布来源，
  所以在组表里漏掉它 = 全图只有那一个区会刷蚁穴。
  全图 garden 区合计约 1500 只时，期望 7~8 个蚁穴（每区约 0.5% 概率）。
  `MOB_TRAITS.ant_hole.spawnMin = 1` 只是【整张地图】的保底数量（`_ensureStructureSpawns`），
  兜住"一整局一个都没随机到"的极小概率 —— **不要**退回"每个区保底一只"（那会变成 32 个穴）。
- 掉落表有三级优先级（`dropDistFor(slug, rarity, mobSlug)`）：
  【该生物对该件花的专属表（`MOB_DROP_TABLE_MOB`）】 > 【该件花的全局专属表（`MOB_DROP_TABLE_ITEM`）】 > 官方通用表。
  为什么要第二层：工蚁/幼蚁的 Leaf 表与通用表完全不同，而 Leaf 同样是蜈蚣的掉落 ——
  把 Leaf 写成全局专属表会把蜈蚣一起改掉。Magic Leaf 与同生物的 Leaf 表完全相同（只入库、不掉落）。
- 红闪【唯一入口】是 `EntityFX.drawHurtShape(ctx, ent, x, y, poly, scale, r, maxA)`：
  有碰撞多边形就填多边形（生物 / Wax 落位实体 / Hornet 尾针的 CRB），碰撞箱本来就是圆的
  （花朵本体的 `R`）就填圆。
  绝不再为某个物种单写"红剪影 / 专属半径"。
- **花瓣**的红闪按用户口径是【贴图自己的形状】（不是一个圆）：`_drawPetalEntity` 用
  `CardRenderer.redArtCanvas(svg)`（素材整张 `source-in` 染红、按 svg 缓存）叠在同一个变换上
  （含 `spinOrigin` 轴心偏移），素材未就绪才退回 `PETAL_R` 圆。
- **Hornet 尾针 / Missile 花瓣**：素材是花瓣 9，CRB 为 `assets/custom/crbs/mobs/11_missile.crb`，
  由 `tools/gen_stinger_crb.py` 生成 —— **必须按 `stroke-width/2` 做圆角外扩**
  （素材是 `stroke-linejoin="round"`，描边才是画面最外沿；只取中心线会小一圈）。
  画红闪时必须套用与贴图相同的变换（平移到实体 → 旋转 `facing - MISSILE_TIP_ANGLE` → 缩放），
  CRB 的归一化坐标是【素材坐标系】，不旋转就会和画面错开。
- 回血增幅（Basil）= `stats.healBonus`，在 `Player.recompute` 里求和成 `player.healBonus`；
  【最后结算】: 所有回血只能走 `PetalFX.ctx.heal`，那里统一乘 `(1 + healBonus)`。
- 有方向的素材（Missile）只有两个声明：数据表的 `launchRadial`（方向取脱轨瞬间的轨道角）
  与 `PetalFX.artTip(type)`（尖端角，绘制与飞行朝向的唯一来源）。
  飞行朝向每帧由速度重算（`atan2(vy,vx) - artTip`），不依赖快照时机；
  实体推进与快照回填两处用同一个公式。
  退场朝向必须【定格在进入退场那一刻的画面朝向】（`Player._petalExitRot(b)`）：
  飞行体的 `flightRot` 与轨道花瓣的径向角是两回事，死亡时切回径向会在消失瞬间歪一下。
- 伤害唯一入口 `LocalServer._dmg(atk, armor) = max(atk - armor, 0)`，四个方向共用。
- 接触伤害每 tick 一次、一次为完整面板值，无伤害冷却与单次上限；
  只有花朵本体有 `FLOWER_HURT_INVULN` 受伤无敌帧。
- 花瓣命中生物没有位移事件（`kbT` 只是"这次接触已结算减速"的脉冲冷却）。
- 飘字按 0.12s 聚合，数值为窗口内累计。

### 7.4 其它玩家（多人）

- 其它玩家在客户端就是**普通 `Player` 实例**（`Game.remotePlayers`），不是"轻量视图"：
  花瓣、退场、血条、绘制全部走同一套代码，唯一差别是
  `isRemote = true` → `_syncPetals` 只做 `_syncMirrorPetals`（实体集合由快照记录决定，
  客户端不预测别人的装填 / 脱轨）。
- 位置与生物同一条管线：快照只写插值端点（`px/py → tx/ty + blend`），
  由 `_tickRemotePlayers` 每帧还原。直接采信 25Hz 的快照坐标就是"别人一卡一卡地飘"。
- 装备按 `key|rarity` 缓存成**同一个卡对象**（`_remoteCard`），换装时实体按"卡变了就下架"处理；
  每次快照都新建卡对象会让实体的 `b.card` 一直变旧（画着旧卡外形 + 新卡位置）。
- 远端不走 `Player.update`，所以**所有纯表现计时都集中在 `Player.tickRemoteVisuals(dt)`**
  （呼吸、死亡旋转 `corpseT`、无敌光晕 `invulnA`、中毒脸色 `poisonFx`、模式过渡 `modeT`），
  公式与 `update` 里同名段一致。`_tickRemotePlayers` 每帧还调 `_tickHpBar` / `_tickSoil(dt, true)`。
  · 新增任何"玩家身上的动画"时，先问一句：远端靠什么字段驱动？没有就加进 `_snapOtherPlayers`。
- 出场 Q 弹：`v.age` 从 0 开始，死亡→复活时归零重播（与本地 `resetForSpawn` 同一个观感）。
- 花瓣光环粒子（super/eternal）对所有玩家生效：`Game._emitPetalAura(p)` 由 `_tickPetalAura` 逐个调用。
  **粒子按拥有者存放**（`p.auraFx`），绘制时紧贴在该玩家 `draw()` 之前（`_tickAuraFx` 逐个推进）。
  绝不能再统一塞进一个全局数组：全局数组只能整体画在"所有玩家之前"或"之后"，
  画在之后就会盖住别人的花瓣（别人视角里"粒子高于花瓣"），与本地玩家的图层关系不一致。
- 头顶说话气泡：`Game.bubbles`（`_pushBubble/_tickBubbles/_drawBubbles`）。
  只在收到 `kind === 'chat'` 的一方生成（= 聊天框能收到这句话的人）；系统消息/指令没有 `from`，不产生气泡。
  归属靠事件里的 `sid`（服务端 `sendChat` 下发）→ 自己 = `player`，别人 = `remotePlayers.get(sid)`。
  位置每帧取拥有者当前坐标（跟随、零延迟），入场 0.2s easeOutBack 渐大、最后 0.7s 渐隐。
- 遁地：`v.burrowT = sp.burrow ? 1 : 0`，本体不画、只画地面阴影（`drawBurrowShadow`，
  与本地玩家同一段代码，在 `Game.render` 的"地面层"里遍历 remotePlayers 补画）。
- 血条包络/主条/缓冲条走 `Player._tickHpBar`（本地与远端同一段）。
- 玩家离开：花瓣全部转入 `petalExit` 播完退场，视图保留到退场结束再删。

## 8. 数据层

- `RARITIES` 九档：`common → unusual → rare → epic → legendary → mythic → ultra → super → eternal`。
- Dandelion（蒲公英，生物 id 36）：障碍型（`speed: 0` + `immovable`），数值整表在
  `MOB_RARITY_OVERRIDES[36]`（本体 hp/dmg/armor/exp + 小绒球的 `missileHp/missileDmg/missileDur: 5`）。
  · 碰撞箱 = `assets/custom/crbs/mobs/36.crb`，由 `tools/gen_mob_crb.py 36` 从素材矢量提取
    （`PART_MAX_R['36'] = 20` 把周边 10 个小绒球排除掉，只留中心本体那个圆，R=17.7/73.462）。
  · 外形**程序化绘制**（`MobFX.register('dandelion').drawBody`）：本体两个圆 + 剩余绒球 + 辐条，
    几何全部来自 `MOB_TRAITS.dandelion.puffSalvo`（素材实测：绒球 R=7、中心距 30、辐条内端 16.6、
    宽 4.667，角度 225° 起每 36° 一颗）。**发射掉的绒球和它的辐条一起消失**，
    已发射数量由快照 `o.puff` 下发（`mob.puffState.next`）。
  · 绒球是**独立实体，从出生就在**（与 Hornet 尾针同一套）：`MobFX.ensurePuffs` 建 10 颗，
    进 `hornetProjectiles`，`flight = false`（挂载态）——有血量、能被花瓣单独打掉、
    发射前后是同一个对象。挂载态不消耗 `life`、位置每步由 `sysMobs -> MobFX.tickPuffs` 重算。
  · 受伤齐射：**只有打本体**才触发（绒球被打走的是投射物结算，不会 arm）。
    第一次受伤只是"上表"：立刻发一颗，之后每 `fireInterval`（0.5s）一颗，直到全部发完（不会停）。
    已被打掉的绒球在轮到它时直接跳过（不占节拍）。速度 `1.3 × PLAYER_BASE_SPEED`、存活 5s。
  · 状态位图：`mob.puffState.mask`，每颗 2 bit（0 挂着 / 1 已发射 / 2 被打掉），
    随快照 `o.puff` 下发；客户端 `drawBody` 据此画"整根黑柄 / 根部残留的一小截 / 什么都没有"。
    发射出去的绒球带走 `1 - stubK` 那截黑柄（`p.stem` / `p.stemW` 随实体下发，
    客户端没有母体对象，不能现算几何）。
  · 绒球带圆形碰撞外形（`MobFX` 的 `PUFF_SHAPE`，`collSize = drawSize`），
    F3 画成圆（`s.kind === 'puff'` 分支），命中判定走 `_segNearDist` 扫掠。
  · 减疗：本体接触与绒球命中都给一层 `heal_down`（与花瓣版 Dandelion 同一套 StatusFX，
    20%/层、30s、上限 100%）。状态不进快照，靠 `hurt` / `healDown` 事件带给客户端。
  · 掉落：只掉花瓣 Dandelion（`MOB_DROP_TABLE_MOB.dandelion`）。
- Rock（石头）掉落：官方 Wiki 的 Rock / Heavy / Moon Rock 三个页签，整表在
  `MOB_DROP_TABLE_MOB.rock`（三件各自独立掷骰）。Moon Rock 页签只有 Ultra 一列 =
  "Ultra 及以上的石头都掉【Ultra】月石"（0.01% / 2% / 2%）。
- 合成（`invRequest` 的 `load / unload / craft / takeResult`）：
  · `craft` **先校验再清 `pendingCraft`**：旧版先清空再判 `target`，最高档（eternal 没有下一档）
    会把整批材料凭空吃掉（既不结算也不返还）。
  · 客户端 `_craftDec` 的 `load` 必须校验回执：镜像乐观时服务端会拒绝，
    把拒绝当成功会让界面显示"装了 5 张"而服务端什么都没有 -> `craft` 永远回 `no pending craft`
    -> 动画播完卡散开、永不成功，且状态卡在 count=5 再也退不出来。失败走 `UI._craftAbort`。
  · 成功且目标为 `super / eternal` -> `_announceCraft` 全服广播（`kind:'sys'` + 稀有度色）：
    `A/An <rarity> <petal> has been crafted by <player>!`（冠词按首字母元音选）。
- 花瓣/生物条目来自 `assets/data/petals.json` / `mobs.json` 的 `list`（官方导出 127 花瓣 / 81 生物 + 本地 starowo）。
  新生物 id 85..92（scarab / hermit_crab / squid / kraken / cannon 等）已补入 `list`、`traits`、`dropItems`、i18n 与行为表；
  它们的移动/仇恨元数据是默认占位（未实装、不可生成）。
- 启用花瓣（`ENABLED_PETAL_SLUGS`）：`basic, light, rose, stinger, pollen, honey, peas, leaf,
  faster, third_eye, web, antennae, orange, missile, wax, rice, corn, wing, ant_egg, clover,
  glass, basil, shovel, soil, rock, moon_rock, dandelion, heavy`。
- Heavy（重）：Rare 起才有卡（本作没有 Unique 档，那一档与 Eternal 同值），冷却固定 10s。
  **隐藏属性** `rotSpeed: -0.4`（每张 −0.4 rad/s）写在 `PETAL_RARITY_OVERRIDES` 里 ——
  它是【数值】而不是能力，所以 `Player.recompute` 的 `rotBonus` 求和入口天然把它和 Faster
  一起结算，不需要按 slug 分支；`rotMax` 有硬下限 `ROT_MIN = 0.1`（`sim/constants.js`）。
  悬浮框只渲染 `rotSpeed > 0` 的行，负值因此天然不显示。
  Rock 生物（`MOB_DROP_ITEMS.rock = ['heavy']`）是它的掉落来源，分布走官方通用表。
- 不可堆叠（`stackable: false`，只有最左那格生效）：`third_eye, antennae, clover`。
  这是"卡不可叠"，不是"效果不可叠"：多个玩家各带一张 Clover 时幸运值照常加算。
- 生物词条键：`MOB_I18N_ALIASES` 把 slug 映射到官方键（蚂蚁家族是 `ant_*` 前缀：
  `worker_ant→ant_worker / baby_ant→ant_baby / soldier_ant→ant_soldier / queen_ant→ant_queen`），
  名字与简介都必须经 `mobI18nKey(slug)` 查，否则中文环境回落英文且没有简介。
  特例：Bumble Bee 的 Pollen 是【生物实体】（`POLLEN_SHOT_TYPE`，slug `pollen_shot`），
  不能借 `Petals/pollen`，词条在 `js/i18n-extra.js` 里单独登记。
- 花瓣名：卡面画 `Petals/<slug>/Name`（短名），悬浮框用 `Petals/<slug>/FullName`（缺省回落 Name）。
  Egg 的短名是 `Egg`、全称 `Ant Egg`；Moon Rock 比照同一口径：EN 卡面 `Moon` / 全称 `Moon Rock`，
  中文没有简化名，卡面与全称都用 `月石`。
- 花瓣默认自转：口径是「**公转 + 自转 = `PETAL_SELF_TURN_T` 秒一圈**」（= 2s），
  所以 `_petalSelfRate` 必须 **减去公转角速度**（绘制角 = drawRot + selfRot，叠加才是玩家看到的一圈）。
  `type.selfSpin` 优先；`orientOutward`（Missile）与落位实体（Wax）不走默认自转。
  Wing 的自转轴心 = 半月形外弧的圆心（`spinOrigin` 按"实体窗口边长"归一化，见 data.js）。
- Soil（泥土）：伤害/血量/Flower Health 按稀有度在 `PETAL_RARITY_OVERRIDES.soil`；
  装备即生效的三项加成走 `PetalFX.bonus` → `Player.recompute`：
  `extraRadius`（+5/件，叠加）、`flowerHp`（按稀有度相加）、`speedMul`（0.75/件，**乘积**）。
  `Player._tickSoil(dt)` 用指数阻尼平滑逼近半径与生命上限（速率 3 = 半径变化速度的 0.5×）；
  改生命上限时当前血量与 `dispHp/ghostHp` 按**同一比例**缩放 → 血条百分比恒定。
  `baseR / baseMaxHp` 是不含 Soil 的基准，`?hp=`/attach/重置 三处必须同步维护。
  【花瓣轨道按当前实际半径】：`baseReach = this.r × (1 + PETAL_REACH) × 1.105`，
  花瓣到主角【边缘】的距离/变化幅度保持设计比例，本体变大时花瓣跟着边缘一起外移；
  旧版用固定 `PLAYER_R_STD` 会让花瓣挤到变大的身上。吸附预筛 `pullR` 随之同步。
  Wax 落点仍用 `p.r`（蜡块不能落在变大的花朵内部）。
- 玩家移动是"推进加速度 + 阻尼"模型（`MOVE_DRAG_ACTIVE = 5` / `MOVE_DRAG_IDLE = 3.5`）：
  每帧 `v = v × exp(-drag×dt) + a×dt`，`a = 目标速度 × MOVE_DRAG_ACTIVE`。
  稳态速度 = `a/drag`，转向保留旧速度一小段（侧滑惯性），松开靠阻尼滑停；
  客户端预测与服务端权威共用 `Player.update`，两端同一份常量，禁止只在单边加力。
- **合成窗口（Craft）**：**服务端权威** —— 客户端只发合成请求 + 播动画；`_gc` 只是服务端
  库存的**只读镜像**（`type.key|rar -> 数量`）。库存增减、成功率、结果计算全在服务端，
  插件改本地镜像改不到权威状态。
  · 入口：左下角 `craftBtn`（`assets/custom/ui/btn-party.svg`，与背包同尺寸，位于其下方）或 `C` 键；
    动效与背包一致（主色 #db9d5a，描边 #b17f49）。**窗口宽 432px（背包 1.5×）、
    高 1.3×（max-height 530px），增加的高度全给下方卡片列表**，舞台固定 178px。
  · 舞台 `.craft-stage` 用 `flex: 1 1 auto` 吃满主行剩余宽度（按钮侧栏固定 112px 靠右），
    5 槽不能被挤窄。5 个材料槽按【正五边形】排列（一个顶点朝上），空槽/卡片均 48px。
    **点击空槽或卡片 = 卸下全部材料**（服务端 `unload` 把已扣的装载返还背包；动画中不可卸）。
  · 多张卡【均摊到 5 个槽】：`base = count/5 | 0`、`rem = count%5`，前 rem 槽 +1，
    每槽卡面带 xN 角标（`CardRenderer.createCard({count})`），合成过程中角标同样保留。
    不再把散卡堆在中心，也不显示损耗。
  · 下半列表：库存按【花瓣种类】分行，同种不同稀有度同一行，每行 8 格 common..super
    （**Eternal 不计入**）；有货格常显，**库存 + 同种同稀有度已装载的剩余张数 ≥ 5 才上色可点**
    （`_craftCellOn`：失败后装载槽里剩的 1~4 张会被下一次 `load` 先返还，所以能补齐一炉），
    否则灰化不可点（`on/off` 类 + `.off .card { filter: grayscale }`），零库存格同样是灰槽。
    库存被扣到 0 时直接隐藏该格卡面，不留旧角标的幽灵卡。
    悬浮只出 tooltip，无额外 hover 样式。
  · 点击装材料即【服务端扣料】（`inv{op:'load'}`），背包数量立刻减少；卸下走 `unload` 返还。
    服务端 `load` 的够不够判定必须把【同种上一批 pending 的返还量】算进去（`_invCount(key) + refund`），
    否则"装载 3 张 + 库存 2 张"要装 5 张会被误拒，客户端却按补齐显示 —— 既不扣料也能反复点。
    **调试模式不跳过 `load`**（`_craftDec` 一律上行）：`craft` 只消费服务端 `pendingCraft`，
    跳过装载就永远拿到 `no pending craft`，表现为"既不成功也不损耗"。
    调试库存是 ∞，Shift 批量装料只发有限批次（5.0k 张，均摊到 5 槽 = 每槽 1.0k）；服务端入口拒绝非有限 `n`
    （`Infinity` 会让 `craft` 的 `while (left >= 5)` 永远退不出去）。
    服务端 `_invCount/_invSet` **实时读 `window.__debug`**（不缓存字段）：设置里关掉调试后
    立刻恢复真实库存，不会残留"无限库存、怎么扣都不掉"的状态。
    5 槽待合成卡与背包卡同款悬浮框（类型实时读当前 `st.kind`，换卡自动跟着变）。
  · 点击行为：① 异种 → 退回现有材料再装 5 张；② 同种不足 5 → 补齐；
    ③ 同种已满 5 → 再叠 5 张，只更新 xN 角标，**绝不自动开始，必须点 Craft**；
    ④ **Shift+点击 → 批量装入全部库存**（调试 ∞ 按 5.0k，均摊每槽 1.0k），
    **仍需自己点 Craft** —— Shift 不再自动合成，全 UI 没有任何自动合成入口。
  · Craft 按钮描边深灰 `#242424`（不再是纯黑）；不足 5 张时 `:disabled` 灰底
    `#5a5a5a` + 略深描边 `#3a3a3a` —— JS 只给可用态写 inline 目标色，不可用态清空 inline 让 CSS 生效。
  · 成功率表在 `assets/data/rarities.json` 的 `craftChance`（`data.js` 的 `CRAFT_CHANCE`；50/40/30/10/3/0.5/0.2/0.1%，按目标稀有度），
    **服务端据此计算，目标由 `craftTargetOf` 从材料稀有度推导，不采信客户端上报**；
    失败损失 1~4 张四档均分（`1 + floor(random*4)`），剩余必定 1~4 张留在装载槽里，
    损耗在合成窗里以"尾部槽炸卡 + 剩余张数变少"体现；调试模式下库存是 ∞，但 `left` 仍按
    真实损耗减少（合成窗里看得到掉卡），成功结果照常进 `pendingResult`。
  · 计时由服务端回执驱动：`_craftStart` 只发 `inv{op:'craft'}` 请求，**没回执就一直聚拢/张开，
    绝不自行结算**；收到后先确保动画时长够 `minCycles`，再在【下一次聚拢】走半程到最紧后
    **停留** `holdDur = 1.25×1.6`，停留结束才 `_craftResolve` 展示回执结果。
    周期固定 `_CRAFT_CYCLE = 1.25s`（原 0.5s ÷ 0.4，速度 0.4×）。
  · 动画：每周期 `close = 0.5 - 0.5cos(pr·TAU)`（末次只走 0→0.5 的聚拢半程再 hold）；
    抖动幅度 ∝ close；中途粒子只在聚拢段迸发（close>0.55 且相位上升），
    方形、目标稀有度色、unusual 1~2 → eternal ≈500，走 UI 层 canvas `.craft-fx`。
    **5 个槽位本体和卡同步收紧/张开**（不是静态灰槽）：`_craftStart` 逐帧写槽位 left/top
    到中心，`_craftSpread(dyingSet)` 用【同一条 120ms 弹簧曲线】
    `cubic-bezier(.22,1.45,.36,1)`（起步快、尾段减速并轻微过冲）把槽位和卡一起放回五边形。
    · **批量合成**：服务端 `invRequest({op:'craft', key, n})` 一次性算完所有轮（成功 +1、
      失败损 1~4 且剩余继续复用，直到不足 5 张），扣 n 加 wins 后回传**整份新背包** +
      `{wins, losses, left, target}`；客户端只展示 `.craft-big` 的 **xN 角标**，不逐轮重播。
      守恒：`wins*5 + losses + left === n`，且 `left < 5`。
    · 结算表现：成功 = 中心【原地炸粒子】+ 成品卡，卡堆保持聚拢、**不重建卡面（避免闪一下）、
      5 个空槽先不出现**；点结果卡（`_craftTakeResult`）或下一拨才从中心张开。
      失败 = 炸卡取【尾部槽】：`nDying = 原可见槽数 - left`。旧版随机选会命中前排保留槽，
      渐小后本该有卡的槽反而空一格（看起来多损一张）。`_craftSyncCards(false,'keep',dying)`
      只把前 left 槽换成 x1，尾部被炸槽保持可见并随槽飞回；
      **从飞回这一刻就 `_craftPop(out)` 渐小**（220ms > 120ms 回位，移动全程都在缩），
      粒子一次性崩出并 `follow` 卡片逐帧跟随，卡隐藏后留在最后位置飞散（不跳回中心、不持续崩）。
      槽从 scale(0)/opacity(0) 渐大渐显（聚拢阶段槽隐藏）。
    · 渐小与渐大同为 `.22s` + `cubic-bezier(.3,1.5,.5,1)`（同样弹感）；
      **所有 `_craftFxBurst` 都立即渲染首帧**（成功粒子也不再有延迟）；
      炸卡粒子短寿命 0.08~0.18s；`.craft-fx` 的 `z-index:0` 低于槽(1)与卡(2)。
    · 成品在 `craft` 时只进服务端 `pendingResult`，**不写 inventory**（背包/合成列表不提前显示）；
     点中心结果卡或被替下时 `_craftTakeResult` 发 `takeResult` 才真正入包，
     并走 `_craftFlyToBag`：克隆结果卡飞向左下角背包按钮（canvas 克隆不带像素，
     需 `drawImage` 手动复制），给出"已返还背包"的可见反馈；结果卡收起、**不落到槽里**。
    · 切卡 / 加卡 / 卸下统一走 `_craftPop(el)` 渐大渐小，**渐大渐小同为 220ms**
     （CSS `.22s` 与 JS 隐藏定时器 220ms 对齐）。**pop class 同时加在 `.card` 与数量角标
     `.card-count` 上**：角标是 canvas 的兄弟节点，只动 canvas 会出现"卡没了、xN 才突然消失"；
     角标自带 `rotate(30deg)`，用专用 `craft-pop-count` 关键帧保住旋转。
     pop 绝不作用在 `.craft-card` 本体：本体的 `left/top/transform` 由合成动画逐帧写，
     被 CSS animation 覆盖会把卡锁在 `scale(.35)/opacity .4` 看起来"消失"。
    · **点击不闪**：`_craftSyncCards` 对同种卡（`el._craftKindKey === st.kind.key` 且未在渐小）
     只 `CardRenderer.setCount` 改角标、**不重建 canvas**；异种才重建。
     ① 异种装载 = 全部渐大；② 不足 5 补齐 = 只给原来为空的槽（`before..4`）播渐大；
     ③ 同种已满再加 5 张 = 只换角标、完全不播动画；④ Shift 批量装载也不额外闪、不自动合成。
     `_craftStart` 开头强制清残留 pop 并恢复可见；`_craftSeat` 归位清 `transform`，
     防止上次合成的旋转/位移残留导致"放卡会歪"；`_craftPop` 用 `clearTimeout(el._craftPopT)`
     + `children[0].parentNode !== el` 判据防止旧定时器把新装的卡隐藏。
     **没有蒙版、没有右上角多余结果卡**（旧 `.craft-out` 已删）。成品由服务端加进背包并回传；
     中心成品卡 `.craft-big` 同样绑【卡牌悬浮框】（类型/稀有度实时读 `st.result`，成功后才出现）；
     `craftGo` 绑定 `click -> _craftStart`；`_craftSyncTop` 显示成功率，空槽显示 `?`。
- Antennae 的 `sight` 为官方视野比例，相机缩放 `1/(1+sight)`；
  所有以屏幕尺寸计算视口的位置都要除以缩放值。
- 一卡多体的显示口径由 `PETAL_STAT_DISPLAY` 声明：`each` 单体值 / `total` 合计值，
  只影响悬浮框、卡面与卡槽水缸；实体结算永远用单体值。
- 卡面多体排布只有一张表：`CardRenderer` 的 `LIGHT_LAYOUTS[n]`（阵型型走 `FORMATION_LAYOUTS`），
  几何以单体直径 D 为单位、`k` 是单体缩放；新增 N 体花瓣只补档位，不写花瓣专属系数。
  引擎不做“整簇缩放”（`drawMulti` 的 scale 恒为 1）：单体大小只由素材内容与 `k` 决定。
- Ant Egg 的 `51.svg` 里只是【一个蛋】素材（原四蛋图已拆成 4 个独立实体）。
  **卡面按官方截图实测（2026-12）摆 4 个蛋**：`LIGHT_LAYOUTS[4] = [{x:0.39,y:0,k:0.78}（右）,
  {-0.39,0}（左）, {0,0.39}（下）, {0,-0.39}（上，最后画=最上层）]`。
  官方比例（88×97 截图，卡面内板 66×66）：单蛋 ⌀ = 内板宽 **39.4%**、圆心距 = **0.5 蛋径**
  （4 个蛋叠成"一坨"，重叠半个半径）、簇宽 = 2d = **78.8%**、簇高 74.2%。
  实机校准：`dev/_egg_live.js` 量我们自己的渲染 —— k=0.73 偏小 5%（37.8%/73.3%），
  最终 k=0.78 / r=0.39 实测单蛋 40%、簇宽 77.8%（对上官方）。
  走过的弯路：r=0.60/k=0.72（蛋 34.7%、簇 94.7% → 蛋小还摊太开）；k=0.82 偏大 13%。
- 花瓣实体的绘制直径 = `CardRenderer.entityArtSize(svg, PETAL_ENT_SIZE)`：
  素材窗口相对 Basic 参考窗口的比例。卡面与世界用的是同一套比例，所以素材本身大的花瓣
  （Basil）在世界里也大，不再一律塞进同一个方框。
- 属性【标签】颜色只有一个来源：`assets/data/rarities.json` 的 `colors.statLabel`（`data.js` 的 `STAT_LABEL_COLORS`；health/damage/heal/armor/
  poison/bonus/duration），每行构建时写进 `row.labelColor`。绝不按行序取色——
  卡上缺一项或新增一项属性时，其它属性的颜色会串位。数值列固定白色，
  只有需要强调的数值（Max Mob Rarity 的稀有度名）才用 `row.valueColor`。
- 生物衰减值 / 环境幸运值（Clover）：每个【自然生成】的生物出生时按所在地点的环境幸运值
  调整稀有度。`LUCK_BASE = -0.6`（= 60% 概率降一级）；Clover 在玩家 `CLOVER_LUCK_R = 1000`
  内叠加 `stats.luck`（+0.1 … +0.9），上限 `LUCK_MAX = 4.0`；
  统一公式 `luckRarityShift(luck) = sign(L) × (floor(|L|) + (rand < frac(|L|) ? 1 : 0))`，
  例：1.3 -> 必升一级 + 30% 再升一级；结果钳在 `[common, LUCK_MAX_RARITY = super]`
  —— Eternal 永远不能自然生成。回合入口是 `LocalServer._rollSpawnRarity`，
  `/summon` 等非自然生成不经过它。
- Glass：穿透实体、没有血量，接触生物时每一片实体每 `interval` 秒结算一次单向伤害；
  图层在生物之上（`overMobs` + `Player.drawOverMobs`）。
  **美术 = 官方素材 `assets/petals/79.svg`（一片圆角三角碎片），不再自画碎片**：
  本地只有这一种 79.svg，官方那"几种碎片"没有对应素材文件（2026-12 用户口径：
  找不到素材就删掉自画的，用回默认）。`PetalFX.register('glass', …)` 的
  `drawBody`（GLASS_SHARDS / glassShardPath / drawGlassShard）已整块删除；
  要恢复多种样式，唯一正路是拿到官方那几张 svg 并按 `SpriteStore` 的正常素材通道加载。
- Basil：`healBonus` 只有 Mythic+ 四档（Mythic 45% / Ultra 50% / Super 55% / Eternal 60%）；
  没有伤害、没有血量、没有碰撞（`noDamage + noHealth + noPush +
  noKnockback`），也不结算伤害；装填 2.5s。悬浮框只有 `Healing Bonus: +45%` 一行，
  标签色与 Heal 属性完全相同（`STAT_LABEL_COLORS.heal`）。
- Orange：三实体阵型，伤害按目标上次实际受伤追加计算，上限 `Max Damage`。
- Rock（生物 id 1）：障碍型 + `immovable`（重量 Infinity，与 Ant Egg 同口径），数值在
  `MOB_RARITY_OVERRIDES[1]`（官方只给区间时取下限）。外形**不读素材**：`MobFX.register('rock',
  { drawBody })` 按 `mob.seed` 生成「等分角 ± 小抖动、半径 ±5%」的闭合多边形，端点数从
  common 的 5~6 个线性长到 eternal 的 40~50 个（相邻端点最大间隔 ≤1.6 步长，不会出现长直边）；
  同一条路径先填后描（描边跟着形状走）。碰撞箱【不是圆】：`MobFX.register('rock', { colliderPts })`
  返回同一份顶点的归一化版本（再向外扩半个 lineWidth），`Mob._ensureShape` 的通用钩子
  `MobFX.colliderPts(mob)` 把它直接当成普通 `shape { pts, r }` —— 画出来那条外轮廓描边就是判定形状，
  碰撞/推挤/受击红闪/F3 全部同源。体型走 `MOB_TRAITS.rock.sizeScale = 1.0`（与同级虫子同口径）。
  引擎侧通用钩子：`Mob.draw` 先问 `MobFX.drawBody`（返回 true 跳过贴图），
  `Mob._ensureShape` 先问 `MobFX.colliderPts`（返回顶点则跳过素材轮廓）。
- Dandelion（花瓣 id 15）：一卡多体【Light 型】（`PETAL_SUB_COUNT.dandelion`：mythic 2、ultra+
  3，其余 1，每体各占一个轨道位）+ `orientOutward`：素材不是旋转对称的，`PetalFX.artTip`
  **不写死角度**，而是由 `CardRenderer.partCenter(15, '#cfcfcf')`（离屏 getBBox 按 fill 分组）
  实测白色绒球相对图形中心的方位，再统一 **+3π/4 校正**后作为 artTip（素材里 `#cfcfcf` 的
  实测侧是根部一侧，先 +π；实机又向左偏 45°，再减 π/4 —— 绘制角 = 轨道角 − tip，
  向左偏就减 tip）。于是实体上绒球朝外。
  **卡面多体排布走官方口径**（`DANDELION_LAYOUTS`，值为 `() => 布局` 的函数，逐像素量自 wiki 的
  神话/究极/超级/永恒四张 180px 卡）：每颗绒球按【原大】画（`k = 1`，不再缩到 0.62），n 颗排在
  半径 = 0.5 × 绒球直径 的环上，方位角 `a = i·2π/n` 从【正右】起算，朝向 `rot = a + π/2 − π/n`
  （2 颗时 = 0° / 180°，两条茎一上一下穿过簇心；3 颗时 = a + 30°）。环半径的单位是「单体直径 D」
  而 `cards.js` 的 D = 素材内容宽（含茎），所以 `dandelionRing()` 先把 `#cfcfcf` 包围盒换算到同一个 D；
  朝向绕【素材框中心】转，绒球在框内偏了 (ox, oy)，所以画点 = 目标点 − R(rot)·(ox, oy)。
  实体侧的 tip 与卡面布局【已解耦】（卡面不再读 tip）。
- 状态【分层】模型（`js/sim/status.js`）：`ent.status` 每次施加都是独立一层
  `{ id, dur, value, src }`，各层并行计时；`StatusFX.list/get` 返回每个 id 的聚合记录。
  · **可叠加**（`def.stack === 'add'`，中毒 / 减疗）：聚合值 = 所有未过期层的总和
    （305/s 3s + 第 2s 叠 135/s 5s -> 305 / 440 / 135 / 0），`maxValue` 封顶；
  · **不可叠加**（缺省，蛛网）：聚合值 = 各层最大值，时长同样并行（同值层合并成一层刷新时长）；
  · 同一来源（`opt.src`，例如同一只蜘蛛的 `netId`）的可叠加状态只刷新时长、不叠数值。
- Dandelion 命中叠 `heal_down`（`PETAL_TRAITS.dandelion.healDown = { amount, dur, max }`）：
  `stack:'add'` + `maxValue:1`，每层独立 30s；扣减只看 `StatusFX.healMul(ent)`，
  在唯一回血出口 `PetalFX.ctx.heal` 里与 Basil 的增疗相乘 —— 新回血来源天然支持减疗。
- 状态条带（`UI.renderStatus`）：每条 = 圆角条带（`def.bandColor`，比图标色略浅）+ 圆形图标
  （`def.color` + `def.glyph`）+ 数字；数字文本来自 `StatusFX.textOf(rec)`（蛛网 = 移速减少百分比、
  中毒 = 当前每秒毒伤、减疗 = -20%…），宽度用 canvas `measureText` 量出、CSS `transition: width`
  平滑过渡。**无描边**：原 2px 黑边改成条带内边距（本体更宽）。入场 = 0.55 倍渐大渐显，
  退场 = 脱离文档流留在原位渐小渐隐；新条带出现/旧条带消失时，其余条带用 FLIP 平滑让位，
  整行 `justify-content:center` 始终居中；元素按 id 复用，不整体重建。
- Missile：发射链路与 Peas 相同（`launch` 能力字段 + 引擎默认 `detach`/`flightOf`）；
  reach 下加载完成即沿当前轨道角径向飞出（`launchRadial`），直线飞行 2s，参与实体碰撞。
- Hornet：追击速度 0.95× 玩家，尾部 Missile 为 MobFX 子实体，独立受击，消失后 0.5s 重生。
- Shovel：装填按稀有度递减（`PETAL_RARITY_OVERRIDES.shovel.reload`：15.0 / 13.1 / 11.8 / 10.1 /
  8.5 / 6.9 / 5.2 / 3.6 / 2.0 / 2.0 s，唯一入口 `petalReloadOf(card)`）；detect 模式装填完成即遁地 2s。
- 可自然生成生物（`SPAWNABLE_MOB_SLUGS`）：`ladybug, bee, bumble_bee, centipede, spider, hornet,
  soldier_ant, worker_ant, baby_ant, ant_egg, queen_ant, ant_hole, rock, dandelion`。地图 TMJ 里的旧名走
  `MOB_SPAWN_ALIASES`（`ant_soldier / ant_worker / ant_baby / ant_queen` → 对应物种）。
- **多地图与未实装内容口径（自动跳过、不改权重/概率）**：
  · 服务端扫描 `assets/static/maps/*.tmj` 加载所有地图；传送门按 `warp` 对象的 `map`/`warp_point` 连通，
    目标地图不存在的门（如 desert→pyramid 无 `pyramid.tmj`）由 `portalOff` 自动关闭；
    `enabled:false` 的 warp 与 `warp_destination` 对象只作落点（不触发/不绘制/不吸人），仍可被 `portalNamed` 找到。
  · 生成表里未实装的物种/组**不删除**：`parseSpawnMobs` 保留为 `{type:null, weight}` 空槽，轮盘按原权重抽，
    命中空槽 = 本次什么都不生成；区目标数量按「已实装权重占比」缩放（`zoneTargets`），保持期望密度与相对概率。
    整个区全是未实装物种时该区不参与人口分配（不会退回默认物种）。
  · 掉落同理：`rollMobDrops` 命中未实装花瓣（`petalTypeOf` 为空）直接不掉，不重掷、不把概率让给别的掉落。
- 中毒数值在 `MOB_RARITY_OVERRIDES[id].{poison,poisonRate}`，由 `_combatTick` 施加到 `StatusFX`
  （带 `src = 蜘蛛 netId`：同源只刷新时长，不同蜘蛛各占一层、dps 相加），扣血在
  `Player._tickPoison` 读聚合值；状态效果不进快照，客户端由 `hurt` 事件的 `poison`（含 `src`）自挂。
- 隐藏掉落（`DROP_HIDDEN_SLUGS`）：`mana_orb / blueberries / magic_leaf / magic_eye`。
- 掉落按生物稀有度查表，`rollMobDrops()` 返回项带 `chance` 供粒子分级。
- 初始装备：4× common Basic + 1× common Rose；背包 1× common Basic。
- 超长蜈蚣（`CHAIN_LONG_DROPS`）每节独立掷骰，只掉 Basic，不进掉落表。

## 9. 花瓣能力与生物特性

### 9.1 PetalFX

- 注册 `PetalFX.register(slug, { detect, start, update, draw, passive, tick })`。
- 主动形态在 reload 完成并弹出到轨道后跑 `detect`，命中后由 `update` 驱动。
- 被动形态每帧 `tick`，不接管位置、不跳过战斗。
- 物理能力：`trait`、`canDetach/detach`、`flightOf/ttlOf`、`onHit`、`canAttract`。
- 能力字段声明在 `assets/data/petals.json` 的 `traits`（`data.js` 的 `PETAL_TRAITS`），注册项 `traits` 只是可选覆盖。
- `bonus(type, rarity)` 返回 `{ rotSpeed, reach, sight }`，`Player.recompute()` 只求和。
- 装备型饰品（`accessory`）不进轨道、无装填、不参与战斗；`drawAccessory` 可接管绘制。
  - `drawAccessory(ctx2d, acc, player, R, geom)` 的 **geom = { x, y } 是绘制圆心**：
    世界里是玩家坐标，左上角状态框头像传自己的画布中心。注册项必须用它，
    直接读 `player.x/player.y` 会让头像上的挂件画到画面外。
  - `bodySkin: true` 的饰品（starowo）换的是**主人物本体**而不是额头挂件：
    绘制在 `Player.drawFace`（贴图最大内接圆 → 本体圆 + 粉色描边，见 `BODY_SKIN_RING`），
    `_drawAccessories` 会跳过它（否则额头上会再贴一张）。
  - 左上角头像 `UI._drawHudFace` 复用同一份 `drawFace` + `_drawAccessories`，
    所以"世界里戴了什么，头像上就有什么"；**装备列表必须进 `_phFaceSig`**，否则换装后头像不重画。
- `artVariant` / `artOverlay` 按 `svgId` 改写素材与补画可动部件，卡面与世界共用。

**位图素材（项目第一张非 SVG 贴图）**
- registry 里写 `"file": "assets/petals/xxx.png"` + `"raster": true`；
  `data.js` 把它落成 `type.art`（素材路径）与 `type.raster`（位图标记）。
- 全项目只在 `data.js` 推导素材路径；`main.js` 的 `ASSET_LIST` 与 `cards.js` 都读 `type.art`，
  **不要再假设扩展名是 `.svg`**。
- `cards.js` 的 `asset` / `artImage` / `artCanvas` 都在最前面判 `rasterOf(svgId)`：
  位图直接给图片 URL / Image，跳过"取 SVG 文本 → 量 bbox → 改 viewBox"那一整套矢量流程。
  `loadRaw` 对位图返回 null（不要去 fetch 一个不存在的 `<id>.svg`）。
- 卡面 `drawCard` 按 `naturalWidth/Height` 做 contain 适配，位图因此不会被拉伸变形。
  · **位图卡面例外**：不走矢量那套"上移给名字让位"，而是 cover 铺满内板 + 居中 + 裁到内板，
    也就是"图中心 = 卡面中心、大小 = 卡面、压在卡牌边缘之下"（用户口径）。

### 9.2 轨道

花瓣轨道 = 解析公转 + 残差弹簧：先按 `rotMax × ROT_SCALE` 把花瓣整体搬运同一角度，
弹簧只修残差。这样轨道半径严格等于 `reach`，与转速无关。

**阻尼拆成两份**（2026-12 用户口径：「原来那个阻尼很好，唯一问题就是来回晃悠」——
所以绝对阻尼 `D=7.5` 一个字不动，另加一份只吃晃动的相对阻尼）：
`_syncPetals` 的弹簧 = `a = [K(g−x) − D·v − D_REL·(v − v目标) + grav] / MASS`，
`K = PETAL_SPRING_K = 600`、`MASS = PETAL_SPRING_MASS = 2`、`D = PETAL_SPRING_D = 7.5`、**`D_REL = PETAL_SPRING_D_REL = 20`**。
- `D`（世界速度）= 跟手 / 拖尾：稳态拖尾 = `|v目标|·D/K`（满速 232px/s 实测 ~1px）。**调大它就变肉**（试过 D=28 → 拖尾 7px，被否）。
- `D_REL`（相对目标的速度）= 只吃"相对目标的晃动"：稳态时 `v == v目标`，它一点力都不出 →
  **跟手感与原来完全一致**，只有来回摆动被掐掉。
- `v目标` = 目标点自身的世界速度 = 玩家速度 `this.vx/vy` + 公转线速度 `ω×(g−C)`（ω = `orbitRate·rockK`，
  与解析公转搬运同一个角速度）；钳 ±600px/s 防 `/tp` 瞬移时爆一下。
- `dev/_spring_sim.js`（同一套方程、世界坐标、60Hz 逐步积分）实测：
  · 纯 D=7.5（原）：拖尾 −0.9px；撞开 25px → 17.4→12.1→8.3→6.2→4.3→3.0→2.1→1.6px（1.4s 还在晃）；
    急停前冲 11.1px，之后 10.4→7.8→5.4→3.7→2.6→1.9→1.3
  · 纯 D=28（已否）：拖尾 7.0px（肉）；撞开 5.3→1.2
  · **D 7.5 + D_REL 20（现行）**：拖尾 −1.0px（= 原来）；撞开 25px → **5.5→1.3px（= 晃一次）**；
    急停前冲 7.0px，之后 6.5→1.6
  · D_REL 14：撞开 8.5→2.9（第二下还看得出来）；D_REL 27：3.3px 一次（偏僵）

`baseReach = baseR × (1 + PETAL_REACH) × 1.105` —— **基准是 `baseR`（不含 Soil）**，
不是当前 `r`。Soil 只让花朵变大，不许顺手把花瓣轨道推远；花瓣到边缘的距离只由
延伸参数（`PETAL_REACH` / `reachBonus` / 模式倍率）控制。

### 9.3 MobAI

- 注册键为 `type.slug`，定义包含 `init / create / step / notifyMoved / facing / speedLimit / onHurt`。
- 管线：`step` 取移动欲望 → `limitSpeed` → 阻尼 → `moveEntity` → 撞墙回馈 → `notifyMoved`。
- 内置：`wander`（默认）、`bee`（S 型）、`centipede`（连续弧线）。
- 蜈蚣：追击/避墙最小转弯半径 = 1 倍单节直径；游荡为大半径长弧；与墙保持 1 瓦片。
- 寻路只看 `walkR`：`MobAI._util.steer` 用前方 0.9 格采样，缓存偏转角 0.3s。
- **`mob.chasing`（纯表现标记）**：`Mob.update` 里按"AI 想走的速度是否明显高于游荡速度"置位，
  随快照 `o.chase` 下发。判据是**实际移动欲望**而不是"有没有看见目标"，
  否则站在远处发呆的个体也会被算成追击。
- 蚁族的翅膀/牙尖抖动：游荡 ×1、追击 ×2（`AntArt.drawOver`）。相位是**累积**的
  （`antPhase += dt × HZ × k`），不能用 `now × freq` —— 频率切换那一瞬间相位会跳变。
- 新增生物：`MOB_TRAITS` 声明体型与速度倍率，需要行为时注册 AI，否则用 `wander`。

### 9.4 MobFX 与大招

- 物种在 `MobFX.register('slug', {...})` 声明一次，AI、`Mob`、服务端、客户端全部向引擎查询。
- 大招仅 Super / Eternal 触发，每 1000~1500 tick 一次，持续结束后恢复正常 AI。
- 调度在 `MobAI._ultimateOf / _ultimateStep`，行为由物种定义 `start / during / end`。
- 产出走服务端权威：引擎只写请求字段，`LocalServer` 消费并生成场地实体。
- 蜘蛛：原地自转 3 秒 2 圈并补步态，自转 3 圈后生成半径 2 倍的同级蛛网。

## 10. 地图与渲染

- `GARDEN_TILE = 288`；`WORLD_R = 1125`；`SPEED_SCALE = 5`；`PLAYER_BASE_SPEED = 232`。
- `loadGardenData()` 读取 `garden.tmj` 与引用的 `.tsj`，支持压缩层与 Tiled 翻转位。
- 碰撞：tileset `objectgroup` 多边形归一化 + 瓦片遮罩。
- 相机锁定玩家并夹紧地图边界；抖动 `HURT_SHAKE = 5.98`，按 `dt*30` 衰减。
- 渲染顺序：草地 → 瓦片 → 地面卡/掉落粒子/掉落卡 → 传送标记 → 尸体 → **召唤物金色光环**
  → 生物（按 y 排序）→ 花瓣光环粒子 → 活玩家（花瓣在其内部绘制）→ 普通粒子/飘字 → 调试 → 小地图。
  · 召唤物光环（`Game._drawSummonHalos`）：金色半透明圆环、圆心 = 召唤物本体中心、
    半径 = `r × 1.5 × 等级系数`（下限 9px）、粗细按 ~3.3s 正弦缓慢起伏、相位按 `seed` 错开。
    画在生物之前 = 永远压在生物脚下；常量在 `sim/constants.js` 的 `SUMMON_HALO_*`。
- 视口裁剪：先筛可见集合再按 y 排序；屏幕外余量按半屏。
- 小地图 3 档，`M` 切换；生物点仅在 F3 打开时绘制。第 1 档（局部）的边长与覆盖瓦片数随
  Antennae 视野按 `1/camZoom` 同步放大（量化到 0.05 档后复用同一套 0.6s 过渡），悬浮热区跟随。
- 复活落点 `map.checkpointSpawnPoint(cp, r)` 在检查点矩形内随机取 `canStandAt` 为真的位置，
  失败时网格扫描，最后才用中心 + 碰撞推离。
- 跨地图复活点（`sess.respawns`：地图名 -> `{idx, lv}`，见 `js/net/session.js`）：
  默认重生点 = spring lv0（`RESPAWN_DEFAULT_MAP`）；进入新地图获得该图 lv0（无复活区的地图不登记）；
  走进更高级复活区升级（同等级取更靠后的区域），离开地图清零回 lv0（`WorldSet.transfer`）；
  死亡时在所有地图里取 lv 最高的重生区（同分优先 spring，其次当前地图，再其次先登记的）；
  跨图重生走 `WorldSet.transfer` 同一条通道（warp 先于 respawned 事件），
  客户端转场/加载期间把 respawned 挂起，`setMap` 换好图后再套用；本地单机缺目标世界时
  `LocalNet.request('respawn')` 先加载并 `provideMap` 登记。
- 蜘蛛本体素材由 `SpiderGait.bodyUrl()` 去掉腿部路径后缓存，红闪与步态同源。

## 11. UI

- `UI.init()` 在 `#ui` 中创建所有元素；`index.html` 不写死 HUD。
- 背包、图鉴、设置是独立窗口；`Escape` 只退出聊天输入。
- 快捷栏：主槽 `slots` + 副槽 `subSlots`；点击同列互换；`1..9,0` 换列；`R` 整行交换。
  · **Shift + 左键点装备槽上的卡 = 直接卸装**（官方口径，用户 2026-12）：主槽 / 副槽都算装备槽。
    修饰键在 `_beginPointer` 里【按下那一刻】取（`mods = {shift,ctrl,alt,meta}`），随点击回调
    一起传下去（三个 `_clickFly` 调用点都传 `onClick(card, t, mods)`）；`inventory-ui._updateCell`
    见到 `mods.shift && (drop === 'slot' || drop === 'subslot')` 就调 `UI.onSlotUnequip(i, isSub)`。
    落点 = 既有那两条卸装路：主槽 `moveSlotToInv` / 副槽 `moveSubToBag`（与"拖回背包"同一条，
    卡回背包由服务端按 loadout 差集结算），卸之前先用 `flySlotCardToBag` 播一段飞回背包的幽灵。
    画廊卡（背包里的卡）Shift+点击仍是原来的"点击装备"，没变。
- `CardRenderer`：稀有度外框 + 内板，名称按 i18n 实时绘制，`drawReload` 扇形、`drawHpShadow` 血量阴影。
- 聊天四频道 `local/squad/guild/whisper`，只有 Local 可发送；系统消息红色。
- 聊天指令：`/local /global /map /guild /squad /whisper(/w) /reply(/r) /help /rot-speed /speed
  /print-players /unblock /unblock-all /give /tp /sure /init /resphere /summon /kill /kill-mob`。
- 玩家等级成长（wiki 口径，`js/sim/constants.js` 的 `flowerLevelStatK/flowerBaseHpForLevel/flowerBodyDmgForLevel`）：
  Lv1 基础生命 200、体伤 25；每级基础生命与基础体伤都 ×1.0565；**54 级封顶**（2025-12-15 更新后，
  此前 75 级）。`Player.recompute()` 按 `this.level` 重算 `baseMaxHp`（再叠 Health 天赋/Soil/Relic/Sponge）
  与 `bodyDmg`（再乘 Sharp Edges）；升级（`_grantXp`）/`/set-level`/入服灌存档都会调用它。
- `/set-level <等级>`：**仅限静态模式（LocalNet，无账户库）**，联机服拒绝（`Chat/Command/set-level/StaticOnly`）。
  设等级 + 本级经验归零 → 立刻 `p.recompute()` 同步基础生命/体伤 → 发 `talentsSync` 事件携带最新
  `talentsInfo`（天赋点由等级派生），客户端收到即刷新天赋面板与本地副本属性。
- `/summon <mob_id> <rarity>[<k=v,...>] <count>`，多节生物支持 `type=normal|long`。
- 悬浮框只显示存在的属性；生物属性：Health / Damage / Armor / Poison（总量 + 每秒）。
- 触控层只对粗指针设备创建；摇杆写 `game.touchDir`，`A`/`B` 写 `game.keys.mouse1/2`。
- 卡牌拖拽走 Pointer Events，按 `pointerId` 过滤多指；卡面与卡槽 `touch-action: none`，
  `.win-body` 用 `pan-y`；800ms 内忽略合成 mouse 事件；`pointercancel` 视同取消。
- Boss 条只显示 `eternal` / `super`，Eternal 优先；屏幕矩形外扩 150% 内可见；
  内条与主角血条同口径，`BAR_K = 0.7`；名称与稀有度用实测 ascent/descent 定位；
  显示/隐藏/换位由阻尼驱动，隐藏时保留到动画结束。

## 12. 代码约定

- 经典脚本共享全局作用域：顶层函数/常量不得重名；新增脚本同步 `index.html` 与 `?v=`。
- 中文注释；每个事实只写一处，最近使用处优先。
- **注释只保留两类**（详见 `docs/REFACTOR_PLAN_2026-11-29.md` 第 6 节）：
  1. **特殊写法的解释** —— 不这样写就会错的地方（例：`k 夹在 [0,1]，不外推`、
     `必须用 simT 而不是 performance.now()`）；
  2. **用法介绍** —— 接口怎么调、参数含义、调用顺序要求。
  删除：改动历史、旧实现对比、"以前踩过什么坑"、主观评价。
  超过 3 行仍说不清的，写进 `docs/PITFALLS.md`，代码里只留一行指针。
- 数值来源优先放进数据表或常量表，不在业务代码里写字面量。
- 修改后运行 `python dev/check_versions.py`，并在本地服务器手测核心流程。

## 13. 改动后自检

- [ ] 新增实体：`spawn` → 每帧 `tickEntity`/`sweep` → `despawn`，渲染用 `EntityFX.draw`。
- [ ] 新增表现字段：只在 `FX_FIELDS` 加一行。
- [ ] 新增同步状态：进快照并由客户端镜像，不在两端各维护一份。
- [ ] 新增场地实体：权威 `server.fields`，客户端只读 `netWebs`。
- [ ] 新增系统步骤：加入 `STEP_SYSTEMS` 并写同名 `sysXxx(dt)`。
- [ ] 新增文案：写 `js/i18n-extra.js`，不改官方语言包。
- [ ] 新增数值：放数据表或常量表，并确认悬浮框显示口径。
- [ ] 改过的脚本 bump `index.html` 的 `?v=`。
- [ ] `python dev/check_versions.py` 通过，控制台无报错。

## 经验 / 等级 / 左上角状态框

- 等级表在 `assets/data/levels.json` 的 `xp`（`js/data.js` 的 `LEVEL_XP`；官方 1~300 级，`LEVEL_XP[i]` = 从 i+1 级升下一级所需 XP，
  紧凑字符串 split 而来）+ `xpForLevel(level)` + `XP_MAX_LEVEL`。累计值 = 前缀和，不单独存。
- 加经验**只在服务端**：`LocalServer._grantXp(p, m)`，由 `_hitMob` 的击杀分支调用。
  经验值取 `m.type.rarityStats[m.rarity].exp`；玩家阵营的召唤物（`faction === 'player'`）不给。
  升级循环：`while (xp >= xpForLevel(level)) { xp -= need; level++ }`，满级后不再累积。
- 客户端只读快照：`snap.player.xp / level / xpNext` -> `_applySnap` 写回 `player` 同名字段。
  升级事件 `{kind:'levelUp'}` 只做飘字（等级本身以快照为准）。
- 左上角状态框：`UI.mountPlayerHud()` 建**三层画布**（自下而上：粒子 `#phFx` < 血条/等级条 `#phBars` < 头像 `#phFace`），
  `UI.updatePlayerHud(p)` 每帧由 `Game.render` 调用，**只在视觉签名变化时重画**。
  · 血条 = 游戏内通用血条的同一套画法：黑框 `#2b2b33` + 灰色残影 `ghostHp` + 纯色主条 `hpBarColor(dispHp)`，
    长度按阻尼平滑变化；横向轴线与头像同一条水平中心线，左端被头像压住一点（`pointer-events:none`）。
  · 等级条在黑框里，位于血条正下方、更短（从头像右缘开始，不被覆盖）；悬浮时文字切成
    「本级已有 / 本级需要」（如 `15.0 / 300`，不是累计值）。
  · 头像 = 主角脸的放大版：`UI._drawHudFace` 直接调 `Player.drawFace`（与本体同一份绘制代码，
    中毒变色 / reach-detect 斜切眼 / 哭笑脸 / 死亡叉眼 / 朝向全部跟随）。
  · 升级时 `UI.burstXpParticles()` 在等级条位置迸发黄色**方块**粒子，粒子层在血条之下。

## 合成装载（`UI._craftLoad` / `_craftDec`）

- **服务端回执为准**：`_craftDec` 是 async，等 `inv/load` 成功返回后调用方才改 `st`。
  失败只走 `_craftFail`（覆盖权威库存 + 提示），**绝不再"乐观改 UI 再回滚"** ——
  那正是"卡片点进去直接消失、又退回背包"的成因。
- `_craftLoad` 全程 async；每个 `await` 之后要复查 `st.state === 'anim'` 再继续写状态。
- 服务端 `craft` 只消费 `sess.pendingCraft`，剩余 1~4 张留在装载槽（`pendingCraft.n = left`）。

## 2026-12 一批线上 bug 的修复口径（改这几处前先读）

- **掉线 = 从别人视野里立刻消失**：`sess.detachedAt` 是唯一判据。快照（`snapshot._snapOtherPlayers` /
  `_summonNear`）、主模拟循环（`sys.js` 的 `sysPlayer`）、AI 选目标、推挤、蜡块分离、蛛网减速、
  战斗结算、环境幸运、链体推玩家 —— 这些"遍历 `sessions`"的地方**都要 `if (s.detachedAt) continue;`**。
  掉线宽限期（`DETACH_GRACE_TICKS` = 30s）只为"本人重连不丢进度"，不是让别人盯着尸体看 30 秒。
  主动退出（左上角 ×）走 `{t:'leave'}` -> `removeSession`，立即销毁。
- **复活必须已死**：`requestRespawn` 里 `if (!p.dead) return null;`。删掉它，改过的客户端随时能
  满血 + 无敌 + 传送回复活点（还能无限刷、顺带把复活点往前推）。
- **投射物 vs 落位实体**：花瓣侧的接触半径一律走 `LocalServer._petalContactR(b)`（`b.cr || PETAL_R`），
  不再用常量 `PETAL_R = 32`；有 `shapePoly` 的（Wax）再按多边形复核一次。常量口径就是
  "比 32 大的蜡块被尾针/绒球从中间穿过去"的成因。
- **召唤物不画名牌**：`_spawnSummon` / `_hatchQueenEgg` 都置 `mob.noHpBar = true`，
  `Mob.hiddenHpBar` = `type.hideHpBar || this.noHpBar`（`permanentHpBar` 那个死字段已删）。
  顶部 Boss 条（`js/ui/bossbar.js`）也过滤 `hiddenHpBar` 与 `isSummon` —— 否则 super 熊蜂的
  Pollen、玩家的召唤物都会挤进 Boss 条。
- **召唤物统一体型**：直径按 `SUMMON_SIZE_RARITY`（`'epic'`）算，与蛋/卡的稀有度无关
  （`LocalServer._summonBodyDiam(type, k)`，`forceDiam` 原样采用不取整）。
- **Pollen 有全场上限**：`POLLEN_MAX`（48 颗）。Pollen 是完整 Mob（自己的目标筛选 / 快照 / 绘制），
  没有上限时一波熊蜂能把同屏实体数翻几倍 —— 蜜蜂类掉帧的主因。`_bumbleTick` 每 tick 现数活着的颗数。
- **熊蜂速度只认数据**：`MOB_TRAITS.bumble_bee.wanderSpeedK`（1.05 = 1.5 × 0.7），
  `Mob.wanderSpeedK` 由构造函数从数据表读出；撞墙只有一份实现（通用管线写 `ai.blockedT`，
  熊蜂自己的 `notifyMoved` 已删）。
- **管理员不再默认开调试模式**：调试模式 = 背包全卡 ∞ + 装备不扣料；管理员要那份能力就自己在
  设置里勾 Debug。发卡走管理面板 / `/give`。
- **限流可配置**：`config.json` 的 `rate`（`apiPerWindow` / `windowMinutes` / `newGuestPerHour` /
  `maxConnPerIp` / `wsBurst` / `wsPerSec`），`server/config.js` 只认这几个键，
  `server/api.js` 的 `setRateConfig` + `server.js` 的 `applyRateConfig` 各自应用。
  反代后面默认 `trustProxy=false`，全服共用一个出口 IP —— 那才是"限流太难受"的真凶。
- **点击空白处关闭窗口**：`document` 捕获阶段监听 `pointerdown`，只有 `e.target` 是**游戏画布 `#game`**
  或 `body/html` 时才关（`UI._closeWindowsByClick()` -> 对每个开着的窗口调 `setWindow(k, false)`）。
  不用白名单反向排除：`#game` 在 `#ui` 之外（`refs` 那套 `$()` 是 `root.querySelector`，取不到它），
  而 HUD / dock / 窗口全在 `#ui` 里 —— 判"点在画布上"永远只有空白处成立，且不会误关点按钮时自己的窗口。
  用 `pointerdown` 而不是 `click`：与拖拽起手同一时机，拖卡出门不会先把窗口关掉。
## 洛谷登录（云剪贴板取证，没有官方 OAuth）

洛谷没有给第三方应用的授权页，所以登录用「云剪贴板」取证，全流程在服务端：

1. `POST /api/lg/start`（带 `key`）→ 服务端用 CSPRNG 生成 **10 位代码**
   （字母表去掉易混的 `I/O/0/1`），存在内存 `_lgPend`（`code -> {key, at, tries}`），
   10 分钟有效；同一台浏览器只保留最新一条（重开窗口即作废旧代码）。
2. 玩家去洛谷新建云剪贴板，把代码粘进去保存，复制地址栏里那段 **8 位 id**。
3. `POST /api/lg/verify`（带 `key` / `code` / `paste`）→ 服务端抓那份剪贴板：
   - 内容里必须**整词**出现那串代码（`server/luogu.js` 的 `hasCode`）；剪贴板是
     登录洛谷后建的，它的 `paste.user.uid` 就是账号 → 落库 subject = `luogu:<uid>`；
   - 能改到那份剪贴板 = 那个洛谷号是你的，所以不需要任何密码。
4. 绑定/登录/撞号合并**复用 OAuth 那套 `_applyIdentity`**（`server/api.js`）：
   没绑过 = 绑定；已绑过别的存档 = 登录切过去；两边都有东西 = 挂 `_merges` 等玩家选。
   成功后客户端带 `?lg=bind|login|merge` 整页重开，与三家 OAuth 的返回完全一致。

### 洛谷的坑（改这块前必读）

- **必须带这几个头**：`User-Agent` 用浏览器 UA、`Accept: application/json; charset=UTF-8`、
  `x-luogu-type: content-only`、`x-lentille-request: content-only`。少了任何一个，
  拿到的永远是「安全访问中心」HTML，而不是 JSON。
- **C3VK 挑战**：首次请求会 `302` + `Set-Cookie: C3VK=xxxx`（有的版本是响应体里内联
  `C3VK=...;`），带上 cookie 重试才拿到 200。`LuoguClient.fetchPaste` 里是最多 3 轮的重试。
- **限流（我们自己的，必须保留）**：`LuoguClient` 内部是**全局串行队列** ——
  同一时刻只发一个请求、两次之间至少 `minIntervalMs`(1.2s)、每分钟最多 `maxPerMin`(15) 个；
  命中 429 / 安全页就指数退避冷却（最长 10 分钟）期间不再打；抓到的剪贴板内容缓存 8s
  （玩家连点"验证"不会变成两次上游请求）。**永远不做轮询**：只在玩家点"验证"时出站一次。
  另外 `/api/lg/verify` 还有每 IP 10 分钟 8 次的接口级限流，单条代码最多试 5 次。
- **机房 / 境外 IP 可能只给「安全访问中心」**：这时回 `luogu_blocked`。部署方可以把
  `config.json` 的 `luogu.baseUrl` 指到自己的反代出口（`http(s)://` 均可）。
- 本地联调不需要真洛谷：`node dev/_fake_luogu.js 8099` 起一个假云剪贴板
  （先给两次 302 验 C3VK 重试），再把 `luogu.baseUrl` 指到 `http://127.0.0.1:8099`。
  客户端弹窗在 `js/ui/luogu-ui.js`，按钮在准备页 `#connectLg` 与账户窗口 `accBindLg`。
### 洛谷登录为什么会被"拦截"（2026-12 实测结论）

用本项目自带的请求头直接访问两个域名，结果不一样，务必分清：

| 请求 | 结果 | 含义 |
|---|---|---|
| `https://www.luogu.com/paste/<id>?_contentOnly=1` | **200 JSON**（国内出口） / **451 "not available in your region"**（境外出口） | 这才是真正提供云剪贴板数据的域名 |
| `https://www.luogu.com.cn/paste/<id>?_contentOnly=1` | 302 + `C3VK` -> 200，但是 **「安全访问中心」中转页**（页面里写着"即将离开洛谷"，指向 `https://www.luogu.com/paste/<id>`） | `.cn` 对匿名请求只给中转页，拿不到 JSON |

所以 `server/luogu.js` 的默认行为是：**先请求 `www.luogu.com`，失败再退回 `www.luogu.com.cn`**，
成功后把可用的那台记在 `_base` 里；两台都失败时抛 `luogu_region`（地区不对，要动出口）
或 `luogu_blocked`（中转页）。错误码映射见 `server/api.js` 的 `_lgVerify`。

运维上的三种解法（按推荐顺序）：

1. **换出口**：让服务器用中国大陆的 IP 访问（`.com` 就正常了）。也可以把
   `config.json` 的 `luogu.baseUrl` 指到自己的反代 / 代理（`http(s)://` 都支持）。
2. **带登录态 Cookie**：`.cn` 只对匿名请求给中转页，把浏览器登录洛谷后的 Cookie 头整段抄进
   `config.json` 的 `luogu.cookie`（本项目只用它读取公开云剪贴板，不做任何写操作）。
3. **关掉这个登录方式**：`luogu.enabled=false`，前端按钮会消失（其余登录方式不受影响）。

诊断手段：`node dev/_probe_luogu3.js <8 位剪贴板 id>` 会用工程里同一个 `LuoguClient` 打一次，
打印每个主机的失败原因与中转页指向；`node dev/_probe_luogu2.js <id>` 则是请求头矩阵试验。
#### 洛谷访问不通时的降级链（2026-12 修订）

`server/luogu.js` 的 `hosts` 依次是 **`www.luogu.com` → `www.luogu.com.cn`**，
成功的那台记进 `_base`，之后只用它；配了 `luogu.baseUrl` 就只用配置的那一台。

- `.com`：真正提供云剪贴板 JSON 的域名。境外出口会返回 **451**（区域限制，错误码 `luogu_region`）。
- `.cn`：对匿名请求只返回「安全访问中心」中转页（页内指向 `.com`），错误码 `luogu_blocked`。
- 两台都失败时，报错取信息量最大的那个：有 `luogu_region` 就报它（说明要换出口），否则报最后一条。

**不要走"玩家浏览器代读"**：曾经实现过让玩家把剪贴板原文粘回来（`clientBody`），
因为洛谷不返回 `Access-Control-Allow-Origin`，页面无法自己 fetch，只能人工搬运；
代价是 uid 由客户端提供（可伪造）。已于本次删除，恢复为纯服务端取值。
真要救，就配 `luogu.cookie`（登录态）或 `luogu.baseUrl`（国内反代）。

诊断：`node dev/_probe_luogu3.js <8 位剪贴板 id>` 用同一个 `LuoguClient` 打一次，逐主机打印失败原因。
#### 洛谷登录：玩家在 .com.cn 建剪贴板，服务端只从 .com 读（无任何兜底）

分工是这样的：**玩家侧**用 https://www.luogu.com.cn/paste/new 建云剪贴板、复制 8 位链接
（国内能直连 .cn，弹窗里那个「打开洛谷云剪贴板」就是它）；**服务端侧**只请求
https://www.luogu.com/paste/<id>?_contentOnly=1 —— 因为只有 .com 会返回剪贴板 JSON。

`server/luogu.js` 的 `PASTE_BASE` 就是 `https://www.luogu.com/paste/`，**写死**。
没有域名回退、没有代理、没有 Cookie 注入、没有"玩家浏览器代读"——这些都是曾经的兜底，
实测都没用，已全部删除。

为什么只能 .com：

| 出发地 | 目标 | 结果 |
|---|---|---|
| 中国大陆直连 | `www.luogu.com/paste/<id>?_contentOnly=1` | **451** `not available in your region` |
| 中国大陆直连 | `www.luogu.com.cn/paste/<id>?_contentOnly=1` | 302(C3VK) → 200，但是**「安全访问中心」中转页**（页内指向 `.com`），没有 JSON |
| 经日本代理 | `www.luogu.com/...` | **403 Cloudflare「Just a moment...」**（`cf-mitigated: challenge`） |

结论：云剪贴板数据只在 `.com`；而 `.com` 同时卡"地区"（451）和"Cloudflare 人机校验"（403）。
**能读到的前提是这台服务器本身有干净、允许地区的出口 IP**，不是代码能绕的。
`dev/_probe_luogu3.js <id>` 就是一句话诊断：`luogu_region` = 地区不对，`luogu_blocked` = 被 CF 拦。

错误码：`luogu_region`（451）、`luogu_blocked`（403 CF）、`luogu_busy`（429，指数退避冷却，最多 2 分钟）、
`luogu_upstream`（其它非 200）、`paste_not_found`（404）、`luogu_bad_json` / `luogu_no_user`（解析不出来）。

配置只有 `config.json` 的 `luogu.enabled`（false = 前端按钮消失）。
## ant_hell 内容实装（2027-01-01）

### 约定：detect 模式 = 防御姿态
- 右键/Shift 进入的 **detect 模式**在本项目中就是官方「防御姿态」（defensive position）。
  Yucca 的持续回血以 `traits.yucca.healStance = 'detect'` 声明，只看装备栏（花瓣碎了也继续），不依赖装填。

### 新花瓣（ant_hell 掉落，全部启用）
- `amulet / tomato / compass / relic / broccoli / yucca / triangle / carrot / plank / bone`
  （`assets/data/petals.json` 的 `enabled`；数值来自官方 catalog；triangle 的 `dmg`/`damagePerTriangle`
  由 `scripts/build_data_from_official.py` 从官方 tooltip 解析，tomato 的 `damageRange`/`damageRangeMax` 同理）。
- 行为（`js/petal-effects.js` 注册 + `js/sim/player.js` / `js/net/combat.js` 钩子）：
  · triangle：伤害 = 基础 + `damagePerTriangle`×(同稀有度槽数-1)；eternal 只被 super 三角加成；按槽位计数（Duplicator 副本不算）。
  · tomato：出生起 1s 线性长到 14× 基础伤害，碰撞半径/绘制同步放大（1→2.2×），伤害随当前血量比例缩放。
  · bone：护甲每次受击减半（`PetalFX.onPetalHurt`）。
  · plank：对生物投射物 20×（随当前血量缩放）；不可伸长（`reachImmune`）。
  · yucca：detect（防御姿态）下按 heal/s 回血（`Player._tickHealStance`）。
  · amulet：过量治疗 × `overhealConversion` 转护盾（`Player._healBy/_convertOverheal`）；护盾上限 = maxHp、
    每秒衰减 2% maxHp、受伤先扣盾；HUD 在血条填充区上叠一条白色更窄的独立盾条（`ui.js _drawHudBars`）；
    快照同步 `player.shield`。
  · relic：`flowerHealthPerc` 在 Health 天赋 / Soil 之后乘算 maxHp；装备即带灵能连接（`player.psionic`），
    Eternal+ 给 2000 内同阵营玩家光环（`player.psionicAura`）；装备者的 Ant Egg 孵出 `soldier_termite`
    （`traits.ant_egg.summon.relicSlug`，`sys.js _spawnSummon`）。
  · 灵能连接（`combat.js _psionicApply`）：带连接实体受击时，伤害与 2000 内同阵营的其他连接者（玩家+生物）均摊；
    来自连接的分摊不再二次分摊（`_hitMob(..., skipPsionic)`）。
  · carrot：reach 模式发射（launch/launchRadial/noReach），飞行中撞墙分轴反弹（`Player._syncPetals` 飞行分支）。
  · broccoli：被打碎时爆出 3 枚投射物（120°、不伤击杀它的生物、不受 Duplicator 影响；子弹是标记 `isShot`
    的滞留花瓣实体，伤害/耐久取 `missileDmg`/`missileHp`）。
  · compass：passive tick 按 `activationTicks` 刷新最近 Super+ 生物方向（低档 `broken` 随机方向）；`drawBody`
    在素材上叠白色指针。Magnet 优先与 Eternal 的 Square 追踪本地暂无对应内容。
- 悬浮框（`ui.js _showTip` + `ui/tooltip.js`）：新增 Armor / DamageRange（下限~上限）/
  DamagePlusPerPetal（基础 (+每副本)）/ Missiles / Missile Health / Missile Damage /
  Overheal Conversion / Flower Health / Broken 行；Yucca 的 Heal 显示 `/s`。

### 新生物（fire_ant / termite 两族，ant_hell 生成）
- `assets/data/mobs.json` `spawnable` 加入 10 种；`traits` 声明（速度/体型/queen/onDeath/onHurt/overmind 等）。
- AI（`js/ai.js`）：baby/overmind 用 wander；worker/soldier 复用 soldier_ant；fire_ant_queen 复用 queen_ant
  （`queen.eggSlug/hatchSlug` 参数化，`net/ant.js` 按数据孵卵）。
- 生命周期（`net/ant.js`）：fire_ant_egg 破蛋 30% 孵 avenger `fire_ant_baby`；termite_egg 受击激怒 1000 内白蚁
  （被动用 avenger，其余 noteThreat）、破蛋 10% 孵 `termite_baby`；termite_overmind Super+ 每 4s 禁用附近玩家
  一个槽 4s（reload 通道 + `slotDisable` 事件，`game.js EVT_HANDLERS.slotDisable`）。
- 外观：`js/render/ant-art.js` SPECIES 加入 37/38/23/39/45/46/47/48（与蚂蚁同构分层摆动）；
  `mob-fx.js` 蚂蚁循环注册这些物种。图鉴池随 spawnable 自动包含新生物（仍只显示打过的行）。


## ocean 内容实装（2027-01-01）

### 移除 Oracle
- ocean.tmj 生成区里的 oracle 对象已删除；behaviors-mobs.json 的 oracle 条目已删除（不实装、以后也不会实装）。

### ocean 生成组（`mobs.json` groups.ocean）
- 六种等权 + leech 0.3× + ant_soldier_diver 0.01×：
  `crab:1, jellyfish:1, bubble:1, shell:1, starfish:1, sponge:1, leech:0.3, ant_soldier_diver:0.01`
  （ocean 生成区里只写 `ocean` 的区域按此池展开；`parseSpawnMobs` 已支持组名加权展开）。

### 新花瓣（16 个，全部启用）
- `claw / sand / air / bubble / jelly / lightning / sponge / coral / fang / pearl / shell /
  magnet / starfish / salt / conch / dead_leaf`（数值来自官方 catalog）。
- 行为（`js/petal-effects.js` + `js/sim/player.js` + `js/net/combat.js`）：
  · claw：目标血量 ≥80% 时附加 `extraDamage`（忽略护甲未实现，按普通伤害计算）。
  · sand：4 粒子多体（subCount=4；按独立轨道位，未做同轨道方形阵型）。
  · air：不可见饰品（accessory + invisible，不绘制；装备即加 `extraRadius` 8~72）。
  · bubble（花瓣）：防御姿态（detect）下把玩家沿花瓣反方向弹射（冲量 520，`traits.bubble.propel`），消耗后重装。
  · jelly：接触时按 `knockback` 像素额外击退（applyKnockback，生物受 MOB_KB_MAX 钳制）。
  · lightning：接触生物触发连锁闪电（`LocalServer._chainLightning`，弹跳 bounces 次、lightning 类型无视护甲、命中清零速度），随后自身销毁。
  · sponge：装备即生效——花朵生命 ×0.5；受到伤害转为债务在 period 秒内均匀扣血（毒不吸收；卸下/换装时剩余债务一次结算）；`noHealth` 不可被打碎。
  · coral：被打碎分裂成 2 枚 50% 伤害碎片，再碎再分（最多 2 代，共 7 片；碎片是 `isCoralPiece` 滞留花瓣实体）。
  · fang：接触造成伤害的 `damageHealed` 比例转治疗（`p._healBy`，含增疗/减疗/过量转盾）。
  · pearl：reach 模式投掷（launch），飞行中按 tether 保持牵引距离（leash 260）→ 松手拉回身边并消耗；路径被墙挡则消失（`Player._syncPetals` 飞行分支）。
  · shell（花瓣）：加载完成（activationTicks）给自身护盾 `st.shield` 后重新装填（友方范围未做，仅自身）。
  · magnet：装备即加 `pickUpRange` 到 `player.pickupBonus`（与 Magnetism 天赋相加；未做"仅存活时生效"）。
  · starfish（花瓣）：血量 <75%（`traits.starfish.healBelow`）时按 heal/s 回血，不需要姿态、装填中也生效（`Player._tickHealStance`）。
  · salt：玩家受击前反弹（`_saltReflect`）：同稀有度 100%，mob 每低一档 ×3、每高一档 ÷3；反射忽略护甲（`_hitMob` 直接数值）；对花 20% 未做（无 PvP 敌方花）。
  · conch：被击碎时给自身护盾 `st.shield`。
  · dead_leaf：所有花瓣血量 +`petalHealthBonus`（基于基础血量加算、不与 Petal Health 天赋乘算）；所有花瓣装填 ×(1+5%)（乘法叠加）。
- 悬浮框（`ui.js _showTip` + `ui/tooltip.js`）：新增 Extra Damage / Knockback / Lightning / Bounces /
  Shield / Period / Flower Health -50%（Sponge）/ Damage Healed / Pickup Range / Damage Reflection /
  Petal Health +% / Reload +% 行。

### 新生物（9 种，`spawnable` + `traits` + AI + `js/net/ocean.js`）
- **crab**：绕目标保持 ~260 距离（切线 1.62×玩家速），周期 1.5~3.5s 冲刺 1.8s（1.95×玩家速，方向锁定）。
- **bubble**：被动慢速漂移；`immuneNonPhysical`（免疫毒/电：combat 过滤非物理伤害、不施加毒）；
  死亡 `bubbleBurst`（500 内玩家推 240px、生物 80px）；Super+ 受伤 `bubbleSplit`（1.2s 冷却，生成 Mythic+Ultra Bubble）。
- **jellyfish**：接触伤害类型 lightning（rarities types.dmg）；保持 ~220 距离；`_jellyfishTick` 每 2.5s 对 650 内玩家放电（st.lightning，无视护甲、可链附近玩家、清零速度）；
  Super+ 每 6s 冲击波禁用附近玩家 2 个槽各 4s。
- **sponge**：静止障碍（speed 0、immovable）。
- **leech**：极快直追（2.1×玩家速）；`_leechTick` 贴近后每秒造成 `lifesteal` 伤害并回复自身（首次附着体伤走普通接触）；
  （多节共享血量未做，按单实体实现）。
- **shell**：静止，受击才周期冲刺（0.22s 爆发 3.2×玩家速，间隔 1.3s）；自带护盾 = 初始血量（`Mob.shield`，`_hitMob` 先扣盾），无伤 3s 后每秒回 20% maxHp；珍珠产出/射击未做。
- **starfish**：血量 <50% 进入防御（逃跑 + 每秒回 1/3 maxHp，受 healMul 减疗影响，减疗满则继续攻击；Super+ 减疗减弱）。
- **hermit_crab**：兵蚁式游走；血量首次 <50% 时缩壳获得 +50% maxHp 护盾（`_hermitTick`）。
- **ant_soldier_diver**：兵蚁式游走（hostile 自动索敌）。
- 外观：整图渲染（无分层/MobFX 注册）；无 CRB 时走素材轮廓。
### 简化项已补齐（2027-01-01 下午）
- **Leech 多节**：走现有 `_spawnChain`（`segmented` + `segCount` 11 节 + `chainArt:{head:'34',body:'34'}` + `chainGlue 0.8`
  + `sharedHealth` + `sightRByRadius 80`）；共享血量在 `_hitMob` 把任一节伤害转给链头 `chainHead` 并同步各节 hp，
  链头死亡时其余节一起退场；毒只挂链头（`_applyMobPoison`/`_tickMobPoison`）；AI 附着态（`leechOn`）贴住目标保持
  `victimRadius + 0.6×r`；`_leechTick` 接触即附着、1s 后每秒吸血。链节贴图同用 34.svg（官方素材只有单图）。
- **Shell 珍珠**：走 `hornetProjectiles` 通道（`kind:'pearl', art:'pearl'`，hp/dmg 取 `pearlHealth/pearlDamage`）；
  普通 Shell 每 4s 在附近地面放静止珍珠；Super+ 每 3s 朝最近玩家射出（从壳缘出发）、1.2s 后吸回；life 15s；
  快照下发 `art`，客户端 `game.js` 用 32.svg（pearl 花瓣素材）绘制。
- **Claw 忽略护甲**：`combat.js` 单独计算——基础伤害照常减护甲，额外伤害完整生效、不吃类型倍率。
- **Salt 对花 20%**：`_saltReflect(p, dmg, src, dmgType)`：来源无 `type`（花朵）按 20%；反射走 `_dmg(raw,0,dmgType,hpType)` 保留类型。
- **Shell 花瓣友方护盾**：`session.js` 给权威玩家挂 `p._srv`；`shell` tick 给 600 半径内同阵营玩家加盾。
- **Magnet 仅存活时生效**：`Player._tickMagnet()` 每帧按「该槽装填完成」累加 `pickUpRange` 到 `pickupBonus`。
- **Sand 同轨道阵型**：`formation.slugs` 加 sand；`cards.js SAND_LAYOUTS`（4~7 粒子紧贴正 N 边形、同占 1 轨道位）；
  `traits.sand.dupPerLevel` → Duplicator 每级 +1 粒子（4→5/6/7，封顶 7）；`entityFormationLayout(svg,rarity,nOverride)` 按实际粒子数取布局。
- **视觉特效**：服务端 `bolt`（Jellyfish 放电/连锁闪电）与 `burst`（Bubble 死亡击退）事件 → 客户端 `game.js` 绘制青色折线（0.16s）与白色扩散环（0.35s）。
- **Sponge 铲子**：`_startBurrow` 开头把剩余债务一次结算。
- 仍保留的近似：Leech 身体节贴图复用整条 34.svg；Shell 珍珠吸回=到达壳缘即移除；Starfish 生物 Super+ 减疗近似为 `healMul+0.5`。


## 2027-01-01 修复批次（ocean 后反馈）
- **Magnet 拾取报错**：客户端掉落拾取半径统一为 `DROP_PICK_RANGE + pickupBonus`（原 `p.r*2*DROP_PICK_R` = 56，比服务端 140 小）；服务端 `pickup` 校验对已装备的 Magnet 花瓣按满加成计入上限（容忍预测早一帧），不再出现"拾取未确认"。
- **Sand 拆分**：`assets/petals/26.svg` 改为单颗六边形小黄球（0.55×rose 宽，颜色 #e0c85c；原四球成品备份在 `dev/_orig_petals/26.svg`），配合 `SAND_LAYOUTS` 4~7 边形阵型与 Duplicator 每级 +1。
- **Relic**：改为非轨道饰品（`traits.relic.accessory+invisible`，不占轨道/不绘制），装备即生效（relicPerc/灵能连接）；`drawFace` 按 `relicPerc` 把本体色微调向橙棕（`#c8813c` 混色）。
- **闪电飘字**：`_hitMob(..., dmgType)` 记录 lightning → `_flushDmg` / 投射物/尾针伤害事件用 `combatTypeColor('lightning')`（#36ffe7）而非红色。
- **护甲白条**：HUD 盾条高度 42%→56%→**78%**（`ui.js` min 4；`player.js`/`mob.js` min 3），**纯白无黑描边**；玩家 `_tickHpBar` / 生物 `_tickHpBarA` 在 `shield>0` 时血条必显（满血不隐藏），玩家头顶/生物血条上叠加白色盾条。
- **Rose + Amulet**：Rose detect 条件在满血但有 Amulet（`overhealRate>0`）时也触发，回血溢出转盾（其它回血走 `_healBy` 已自动溢出转盾）。
- **Pearl 立即消失**：tether 增加 `pearlOut`（投出后先飞离 ≥60px 或 0.35s 才允许松手回拉/回收），不再刚脱轨就因 dist<26 被回收；回拉有飞行过程。
- **移除 Compass**：`petals.json enabled` 去掉 compass、删除 traits.compass；`termite_overmind` 的 `drops`/`dropItems` 去掉 compass（剩 tomato/relic）。
- **Conch**：`assets/petals/122.svg` 删除底部文字两 path（#000 描边 + #fff 填充）并平移居中；pop 给盾效果已验证（4.5 盾），白条加粗后可见。
- **Coral 重做**：一卡多体 + 最多分裂 2 次（1 → 2 → 4 块；`Player._coralStage` / `_coralBreak`；满级碎块不再分裂，全碎后复位并 reload 并发 `coralReset` 事件）；伤害按阶段 ×0.5^stage；碎裂块用 `assets/petals/90_broken.svg`（不完整缺口素材）缩小 0.8 绘制；槽位卡面在 stage>0 时用 `brokenSvg`（`inventory-ui.js _updateCell` key 带 `|B`）；快照下发 `cst` 同步客户端 stage/卡面；`_syncPetals` cnt/spot 按 stage 计算（1/2/4，不受 Duplicator 影响）。
- 版本：data 157 / util 68 (ASSET_VER 33) / game 251 / combat 29 / petal-effects 101 / player 138 / mob 105 / ui 235 / sys 18 / inventory-ui 34 / snapshot 15。

## 2027-01-01 修复批次（二：ocean 生物表现 / 西兰花 / 番茄 / 拾取）
- **拾取"无法确认"根治**：根因是两端判定口径不一致 —— 客户端按【散开/叠卡后的卡面位置】在进入 `pickR` 时触发，等服务端校验时却拿【死亡点】和飞行 0.26s 后玩家位置比。现在：① 客户端一进入范围立刻发 `pickup`（飞行与回执并行，回执先到也等 `fly>=1` 再退场，`DropCard.claimDone`）；② 服务端认领判定半径 = `pickRange + DROP_CLAIM_PAD`（`constants.js`，260px 覆盖散开/叠卡偏移）。
- **Shell 珍珠**：`_shellTick` 先转头（`pearlWind` 方向、14rad/s 转到位）再从身体中心吐出（`_spawnShellPearl` 不再偏移出生点）；普通珍珠带初速滑行 0.34s 后停住（`pearlStopT`），Super+ 1.2s 后吸回；珍珠本来画在 mobs 之前 = 图层在扇贝之下。
- **Jellyfish / Crab / Starfish 保留原素材**（不重画外形）：`mob-fx.js` 新增通用【分件动画】`_partRec/_partParse/_partPoint/_partFrame`（按 `<path>` 拆原 SVG 绕铰链旋转，同 AntArt 管线）。Jellyfish(31) 8 条触手绕根部缓慢摆动（2.43rad/s = 1.35×1.8）；Crab(30) 8 条腿交替摆（相位累积：chasing 时 5.2×3 rad/s，停止/游荡时与移速成正比、停住为 0）+ 螯轻微开合 + `facingLocked` 由 AI 控头朝玩家；Starfish(29) 直接用原贴图：解析原 SVG 的 5 段二次曲线轮廓路径，把缩短的腕尖沿腕轴内移（每段仍经过原谷点 V，控制点按 C'=2V-(P0+P1)/2 反推），先用原色（外 #a9403e w10 + 内 #d14f4d w5）描出新轮廓，再把【不缩放的原图】按新轮廓裁剪盖上去 —— 花纹不动、被收缩的边缘覆盖，描边/圆头/边缘连续；本地自转（平时 TAU/16，chasing 时 TAU/s）。腕状态：`_starfishTick` 维护 `starArmMask`（5 bit，1=缩短），每掉 17% 血随机缩短一条、回血随机长回一条（一次只改一条，0.12s 间隔；掉 85% 后最后 15% 血不再操作）；快照 `starArms` 下发，客户端 `_armF` 平滑过渡且一次只动一条。
- **体型/速度**：jellyfish sizeScale 1.2（先 1.5 后按反馈调为 1.2）、speedK 0.4（0.33×1.2≈0.4，AI chaseSpeed 同步 0.4×）、触手摆速 2.43rad/s；shell/crab/starfish sizeScale 1.3。
- **Crab AI**：环绕期头朝玩家、左右小幅往返（strafe 0.85×、定期换向、半径 ~260），`orbit → backup(0.3s 后退) → pause(0.5s) → dash(1.8s, 1.95×)`。
- **Starfish AI**：无目标时静止（只缓慢自转），有目标/防御时移动并快速自转；<50% 仍回血/逃跑。
- **Leech 重做**：只有链头绘制整条 —— 快照新增 `lead` / `chainNext`（`protocol.js SNAP_ENT_THIN`），链头用 `game._mobMap` 取相邻体节插值坐标，画成外 `#292929` / 内 `#333` 的粗圆头折线（平滑弯曲一体）；体节 `drawBody` 直接返回 true 不画；头部两根突起按 `AntArt.HZ`/`MANDIBLE_AMP` 同频同幅开合；`MOB_TRAITS.leech.hideBodyHpBar` → 非头节不画血条（`Mob.draw` 跳过 player 式血条）。
- **Coral 卡面文字**：`CardRenderer.createCard` 新增 `name` / `slot` 选项；`inventory-ui._updateCell` 传入 `card.type.name`（碎裂素材 `90_broken` 不在花瓣表里，原先前查不到名字）。
- **Tomato**：`grow.seconds` 1→2.5（速度 0.4×）；卡面 `skipSprite + overlayAnimated + artOverlay` 按本体实时 `growK` 重画大小（`liveTomatoGrow(card)` 读 `card.slot` 对应的在轨花瓣）。
- **Broccoli**：恢复为【一卡 3 个完整西兰花叠放】—— `112.svg` 拆成单个西兰花（原备份 `dev/_orig_petals/112.svg`）；`petals.json subCount.broccoli` 全档 3、`formation.slugs` 加 broccoli、`cards.js BROCCOLI_LAYOUTS`（3 个错位叠放）；移除 `explodeOnBreak` 爆炸投射物逻辑（`petal-effects.js` 注册为空）。
- 版本：util 70 (ASSET_VER 34) / data 158 / cards 121 / petal-effects 102 / mob-fx 70 / ai 53 / mob 106 / drops 11 / constants 88 / combat 30 / ocean 4 / snapshot 16 / protocol 15 / game 253 / game-snap 15 / inventory-ui 36。

## 2027-01-02 花瓣碰撞箱回调
- **PETAL_R 32 → 16**（`sim/constants.js`）：32 时 F3 圆比花瓣大一大圈、看着隔空命中，且物理分离把花瓣顶在轮廓外 32px 处，吸附（pullMob）被压没。回到 16 后：碰撞圆只略大于花瓣图形，打怪靠进入 `pullRange`（11.25）后弹簧吸到生物轮廓上再接触结算（吸附目标 `near = 距离 - rMean + PETAL_R*0.5`，分离皮肤 2.2 → 花瓣贴在轮廓上揉搓）。Tomato 成长碰撞半径基数随 PETAL_R 同步（满成长 35.2）。
- **天然大碰撞箱走数据表**：官方导出（`docs/api-offical-data/official/raw/petals.jsonl` / `catalog.json`）没有花瓣 hitbox 数值字段（`radius` 只用于 Web / Moon Rock 的玩法属性）；维基仅定性写了 Plank「large hitbox」（以及 Tomato/Clay 成长放大）。新增 `PETAL_TRAITS.hitboxK`（×PETAL_R，`data.js` 透传；`Player._spawnPetalBody` 按它写 `b.cr`，命中/吸附/受击/F3 同一口径），当前 `plank.hitboxK = 1.5`（半径 24）。
- 版本：util 72 (ASSET_VER 36) / constants 89 / data 159 / player 143 / petal-effects 103 / combat 31。

## 2027-01-02 新手教程还原 + 训练场开局 + 传送门调整
- **新手教程（`js/tutorial.js` + `css/style.css` `#tutHint/#tutRing` + `js/i18n-extra.js` `Tutorial/Step/*`）**：
  按官方维基「教程」条目还原步骤链 `start → ach0 → ach1 → ach2 → ach3 → ach4 → ach6 → ach7 → ach8 → ach9`。
  · 顶部提示框：主提示 + 无标题副提示（`Tutorial/MustBeInGame` 未入服标 Ready 按钮；`Tutorial/MustBeAlive` 死亡标左上角退出按钮）；
    主提示里的 `<s val="1.5">`/`<n/>` 由 `Tutorial._fmt` 渲染；`start` 无 Next/副提示（点 Ready 即完成），
    ach0~ach8 条件达成后显示 `Tutorial/Next`，ach9 显示 `Tutorial/Done` 并结束教程。
  · 白色光圈：`#tutRing` 纯白边框 + `tut-ring-pulse`（缩放 1→1.06 + box-shadow 扩散，与合成按钮就绪态同一路数，无渐变），
    每帧跟随目标元素 rect：Ready/退出按钮、快捷栏里刚拾取的那张卡（或背包按钮/画廊卡）、天赋按钮或 `.tal-node.next`、
    合成按钮 / `#craftGo` / 可合成的 `.craft-cell.on`、Next/Done 按钮。
  · 完成条件：ach0 累计位移 ≥ `PLAYER_BASE_SPEED*5`（瞬移大跳不计）；ach1 服务端 `dex` 事件（新账户首杀必发）；
    ach2 拾取回执确认；ach3 槽位签名变化（点副槽卡/数字键换列）；ach4 等级 ≥2；ach6 天赋总等级 > 基准；
    ach7 `UI._gc` 中任一 `|common` 数量 ≥5；ach8 `craft-ui._craftResolve` 成功合成；ach9 Done。
  · 进度：localStorage `florrio_tutorial` + 在线会话 `sess.tutorial`（`net/account.js` applyAccount/serializeSession、
    `server/db.js` sanitizeState 白名单 + `tutorialOf`、`net/server.js` req `'tutorial'` 落库、`server/api.js` withLinks 摘要下发）；
    离线沙盒以 localStorage 为准（忽略内存新会话默认值）。
- **新账户首次入服进训练场**：`server.js` join 在 `addSession` 前用 `store.tutorialOf(acc.id)` 判定未完成 → `tpl.map='training_grounds'`，
  `joined.map` 下发当前世界；`Game.joinServer` 入服后 `_switchToJoinMap` 在展开黑幕下加载并切换；`LocalNet.join` 按 `startMap` 加载/登记地图。
  老账户（无教程记录但已有存档）视为已完成教程，照旧进 garden。完成后重进回 garden。
- **教程期间规则**：`combat.js _rollDrops` 掉落强制 Common；`inventory.js` 合成概率 100%；`session.js _bestRespawn`
  在 training_grounds 且教程未完成时留在训练场复活（不被默认 spring 同分优先抢走）。
- **地图/传送门**：`training_grounds.tmj` 检查点 `respawn_area` → `checkpoint`(level 0)，右下角门 `to_spring` → `spring/from_training_grounds`；
  `spring.tmj` 移除 `to_garden` 返回门（原位改 `from_garden` 到达点，新增 `from_training_grounds` 到达点 (10496,14080) tmj，可站立）；
  `garden.tmj` 的 `to_spring.warp_point` 改为 `from_garden`。
- **非正方形地图支持**：`js/map.js` 把单一半径 `half` 改为按轴 `halfW/halfH`（碰撞网格/移动钳制/生成区/检查点/传送门/小地图/地形绘制缓存/`isInside`），
  修复 training_grounds(30×45)、shipwreck(116×56)、crystal_room(6×7) 竖向被裁、下半张图走不到的问题。
- **服务端 WORLD_SCRIPTS 补 `js/net/ocean.js`**：`sysMobTraits` 调 `_oceanMobTick`，漏加载导致联机服务端首步抛异常。
- **文案**：`zh_CN/en_US tutorial.txt` 的 `Tutorial/End` 末尾追加“请前往右下角的传送门正式开启你的flocn之旅”。
- 版本：css 226 / util 73 (ASSET_VER 37) / i18n-extra 86 / map 48 / server 117 / inventory 7 / combat 32 / session 17 / account 10 /
  client 35 / craft-ui 13 / game 256 / main 66 / tutorial 1；check_versions 0 错 0 警。验证：无头 Edge 在线（41 项）+ 静态 LocalNet（10 项）全过。

## Duplicator 天赋 + 天赋本地化（2027-01-02）
- 天赋名称/描述走官方 i18n：`assets/data/talents.json` 每个 tier 带 `sid` + `params`（来自 `docs/api-offical-data/official/raw/talents.jsonl`）；
  `Talents.localizedName(t)` / `Talents.localizedDesc(key, lv)` 取 `Talents/<sid>/Name|Description`，`formatTalentDesc` 支持
  `{N}` / `{N:tooltip}` / `{N:perc}`（×100 去尾零）/ `{N:rarity}`、params 的 `["pr","eternal"]`、参数替换后的
  `{#Rarities/{0}/NameColored}` 引用；`<n/>` 保留给悬浮框换行，`<c>` 去标签。`rigidBody` 无官方键，走 `i18n-extra.js` 的 `Talents/rigid_body/*`。
- Duplicator 已启用（去掉 `disabled`）。有效子体数唯一口径 `CardRenderer.dupCount(type, rarity, dupLv, isLeftmost)` /
  `petalCountOf(player, card, slotIndex)`（最左侧已装备花瓣 = 主槽第一个非空非饰品，与 `_syncPetals` 的 `equipped[0]` 同口径）：
  Lv1/Lv2 多体(base≥2)每级 +1；Lv3 最左侧再 +1（单体→2 体）；Lv4 解除 eternal/unique 限制（Lv3 时它们除外）；
  `dupPerLevel`（Sand）每级 +1；封顶 `dupMaxCount`（orange 6 / sand 7 / dust 7，默认 8）；`stackable=false` / `coralSplit` / `dupAffected=false`（broccoli）不参与。
- 卡面：`createCard({ bodies })` → `multiLayout(svg, rarity, nOverride)`；单体双份用 `DUP_PAIR_LAYOUT`（两张错位叠放）；
  `LIGHT_LAYOUTS` 补 7/8，`STINGER/PEAS/ORANGE/DANDELION` 补到 Duplicator 可达档位；阵型实体 `entityFormationLayout(..., nOverride)`
  与卡面同形（Stinger 实装半径一半）。
- 卡面刷新/重装：`inventory-ui._updateCell` 的 key 带 `|D<count>`；`talents-ui._apply` 与 `net/talents.js _applyTalents`
  在 Duplicator 等级变化时 `p._initReloads()`（旧实体退场、按新子体数重新生成），客户端同时 `UI.renderInvBar(p)`。
- 快照/重装/碎裂判定（`snapshot._snapPetals` / `sys._destroyPetal` / `Player._killPetalBody` / `_syncPetals`）统一用 `petalCountOf`。
- 验证：`dev/_test/duplicator_test.js`、`dev/_test/duplicator_browser.js` 全 PASS；版本 util 74 (ASSET_VER 38) / i18n-extra 87 /
  data 160 / talents-data 17 / cards 122 / inventory-ui 37 / player 144 / net/talents 9 / snapshot 18 / sys 20 / talents-ui 79。

## 新手教程提示框样式 / 平滑过渡（2027-01-02）
- `#tutHint` 改为与花瓣悬浮框（`js/ui/tooltip.js` canvas 面板）同一套观感：`rgba(0,0,0,.58)` 纯黑半透明底 + `::before` 4% 白提亮层、
  无描边、圆角 6px、`0 4px 13px rgba(0,0,0,.55)` 投影、左对齐加粗 Ubuntu 白字 + 纯黑描边（`text-shadow` 八向纯色，无渐变）；
  副提示用悬浮框附注色 `#f2c14e`；按钮为浅白叠加底 `rgba(255,255,255,.14)` + 白字黑描边，不再用白底脉冲。
- 平滑过渡：`Tutorial._applyHintChange(applyFn, wasHidden)` 量旧尺寸 → `tut-measure` 禁过渡下换内容量新尺寸 → 固定旧宽高后过渡到新宽高
  （`#tutHint` 的 `width/height .22s`，260ms 后恢复 auto 以适配窗口缩放）；按钮/`.tut-actions` 由 `.hidden` 切换改为 `.on`
  （actions 高度 0→28px、按钮 `tut-btn-in` 淡入上滑），出现继续按钮与窗口变高同时平滑进行。
- 验证：`dev/_test/tutorial_style_test.js`（计算样式对齐 + 按钮出现中间帧 + 文案变长宽高中间帧 + 过渡后恢复 auto）全 PASS；
  版本 css 227 / tutorial 2；check_versions 0/0。

## 召唤物碰撞修复（2027-01-02）
- 玩家 ↔ 召唤物无碰撞：`sysPush` 玩家循环 `if (sameFaction(m, p)) continue;`（不推挤/不被顶开）；
  `Player.update` 的 `nearMobs` 过滤同阵营（花瓣不吸、不撞、不推自己的召唤物）。同阵营伤害本就在 `_hitMob` 总闸拦掉。
- 生物 ↔ 生物碰撞用【双方碰撞箱】：`js/sim/mob-shape.js` 新增 `mobVsMobHit(a, b, pad)`（凸包 SAT，`shape._sat` 抽稀 ≤16 顶点缓存，
  `_mobRot` 返回值必须立刻解构）；`js/sim/physics.js` 的 `_pairHit` 在两个实体都有 `shape` 时走 SAT（与参数顺序无关），
  只有一方有轮廓才退回「轮廓 vs 圆」，两边都没有才圆 vs 圆。
- 跨阵营生物接触伤害统一入口 `CombatSystem._mobContactDamage()`（在 `_combatTick()` 里全服每 tick 一次，不再按玩家重复）：
  任意不同阵营 Mob 对（召唤物=0 / 野生=1 / 生成区 team≥2）走同一套 `_pairHit(..., MOB_CONTACT_SKIN)` + `_dmg` + `_hitMob`，
  删除 `_combatTickFor` 里的召唤物特判块；同阵营仍由 `_hitMob` 总闸拦住。
- 服务端轮廓补齐：`tools/gen_ant_body_shape.py` 扩到 AntArt 全族素材 id（5/6/7/8/23/37/38/39/45/46/47/48），
  重新生成 `assets/data/mob-shapes.js` 的 `*_body` 条目 —— 之前火蚁/白蚁（含 Relic 召唤的 termite_soldier）服务端 `shape` 为 null，
  碰撞退化成中心圆（"没应用碰撞箱"）。
- 验证：`dev/_test/summon_collision_test.js`（轮廓存在/SAT 对称/长条敌人差异/玩家无推挤无伤害/双向掉血/多会话不重复/通用阵营/花瓣不撞召唤物）
  全 PASS；`dev/_test_summon_contact.js` 6/6；`duplicator_test` / `respawn_test` 仍 ALL PASS；版本 mob-shapes 14 / physics 26 / mob-shape 16 /
  player 145 / combat 33 / sys 21；check_versions 0/0。

## 左上角社区按钮（2027-01-02）
- `#topBtns` 新增 `#qqBtn`（`assets/custom/ui/btn-qq.svg`：纯色多色块底 + 白色企鹅蒙版剪影）与 `#forumBtn`
  （`assets/custom/ui/btn-forum-spider.webp`，来自用户下载目录最新 webp；CSS 黑底 #000 + 圆角 8px + overflow hidden）。
- 点击 `window.open(..., '_blank', 'noopener,noreferrer')`：QQ → `https://qm.qq.com/q/TRWhDOXnuU`，
  论坛 → `https://flocn.flarum.cloud/`。悬浮提示走 `_bindSimpleTip` 固定文案（不走 i18n）：
  QQ「加入我们的QQ群！」（只有中文，切换英文也不变）；论坛「加入我们的论坛 Join our community！」。
- 论坛按钮只在未入服（`#topBtns.mode-menu`）显示：加入 `#topBtns.mode-game #forumBtn` 的收起规则
  （width 0 / opacity 0 / pointer-events none，与 accBtn 同一套过渡），入服隐藏、退回准备页恢复；QQ 按钮始终显示。
- 验证：`dev/_test/community_buttons_test.js` 全 PASS；版本 css 228 / ui 237。

## 2027-01-02 西兰花修正（官方素材拆分 + 爆炸分体）
- **恢复官方合并素材**：`assets/petals/112.svg` 还原为官方原图（3 个西兰花分体不同角度叠放 + 统一深绿边缘，含扇形柄）；上一版误只保留球体、丢掉柄。
- **拆分三片分体素材**：新增 `assets/petals/112_p1.svg` / `112_p2.svg` / `112_p3.svg`（每片 = 一个球 + 扇形柄，角度按官方素材各自烘焙；外描边用「先画 #2e913b 粗描边路径、再填 #39b54a」保证填充不被描边吃掉）。`main.js` 启动预热时 `CardRenderer.artCanvas` 预解码三片，首次爆炸即可见。
- **西兰花改回官方单瓣 + 破碎爆炸**：`petals.json` 移除 `subCount.broccoli` / `formation.slugs` 的 broccoli / `multCount`；`traits.broccoli = { sticky:false, stackable:true, dupAffected:false, explodeOnBreak:{ missiles:3, spreadDegrees:120, speedK:1.15, life:1.2, sizeK:0.9 } }`。`cards.js` 移除 `BROCCOLI_LAYOUTS`。
- **爆炸子弹走同一套花瓣实体通道**：`Player._queueBreakShots(b)`（`_destroyPetal` 服务端 / `_killPetalBody` 客户端本地预测调用；先入队，下一帧 `_syncPetals` 开头 `_spawnBreakShotsNow` 生成，避免战斗遍历中途改 `petals` 被同一只怪同 tick 秒掉）。子弹 `stationary=true`、`isShot=true`、`sub=1..3`、`gen` 同主花瓣、`card` 复用槽位卡引用；3 枚方向 120° 间隔（基角=主花瓣当时朝向），`drawRot` 记录基角；`ignoreMob = b.lastHitMob` 不伤击杀者；`cr = max(6, PETAL_R*0.62)`。
- **数值**：`data.js` 新增 `petalBodyStats(body)`（`isShot` 时用官方 `missileDmg` / `missileHp`、伤害类型 `types.missileDmg`）；`combat.js` 三处花瓣战斗数值读取改走它。
- **绘制**：`petal-effects.js` 的 `broccoli` 注册 `flight`（子弹寿命）与 `drawBody`（仅子弹接管：按 `sub` 取 `112_p1..p3`，旋转 = `netDrawRot ?? drawRot`，尺寸 = 实体尺寸 × sizeK；主花瓣仍画整张官方 112.svg）。
- **快照占位修复**：`snapshot.js _snapPetals` 只把 `sub===0` 记入 `hasSlot`（避免爆炸子弹占住槽位导致主花瓣移除后不补 dead 占位记录、客户端匹配不到记录不走 `_killPetalBody`），占位循环跳过已存在的同槽同 sub 记录。
- 版本：util 75 (ASSET_VER 39) / data 161 / cards 123 / petal-effects 104 / player 146 / combat 34 / sys 22 / snapshot 18 / main 67。check_versions 0/0；无头 Edge 静态托管验证 14 项全过（单瓣、112 恢复、3 枚子弹 120°、hp 3.333、ignoreMob、客户端同步、Missile Damage 6.25、分体素材齐全）。

### 社区按钮图标修订（2027-01-02）
- 图标改为 128×128 点阵 PNG（`assets/custom/ui/btn-qq.png`、`assets/custom/ui/btn-forum-spider.png`），外框/圆角内板几何与既有按钮一致
  （外框 2..62 rx9、内板 5.4..58.6 rx6.5）：QQ = 白底（用户口径）+ QQ 蓝描边 `#2f8cc4` + 下载的企鹅位图（`dev/_shots/qq-penguin.png`，来自用户提供的 image.png / icons8）；
  论坛 = 黑底 + 深灰描边 `#474747` + 蜘蛛位图（用户 Downloads 最新 webp，源 `dev/_shots/spider-src.webp`）。
- 生成脚本 `dev/_test/gen_btn_icons.js`（无头 Edge canvas 合成导出 PNG）；`ui.js` 引用 `.png?v=1`；`#forumBtn` 不再需要 CSS 黑底/圆角。
- 验证：`dev/_test/community_buttons_test.js` 全 PASS；版本 css 229 / ui 238。

### 社区按钮再修（2027-01-02）
- QQ 按钮也只在未入服显示：`#topBtns.mode-game #qqBtn` 加入收起规则（与 forumBtn 相同；菜单态两颗依次弹出 delay .07/.10s）。
- QQ 图标描边改淡灰 `#bdbdbd`（`dev/_test/gen_btn_icons.js` 重新生成 `btn-qq.png`；内板仍白底 + 企鹅位图）。
- 论坛悬浮文案改走 i18n：`UI/Community/Forum`（`i18n-extra.js`：en_US `Join our community!` / zh_CN `加入我们的论坛！`）；QQ 仍固定中文 `加入我们的QQ群！`。
- 验证：`dev/_test/community_buttons_test.js` 全 PASS；版本 css 230 / ui 239 / i18n-extra 88。

## 层级修订（2027-01-02）
- 死亡界面 `.death-overlay` z-index 900 → **20**（高于世界画布与晕影 10，低于全部 UI 45+ 与窗口 100）：
  死着也能开背包/天赋/设置等窗口，窗口不会被死亡面板压住；Continue 仍可点。
- 弹出窗口层统一抬到 **1300+**：`.amodal-wrap`（管理端玩家详情 / 账号合并）CSS 1300，`admin-modal._layout` 递增基数 1300+i；
  `#lgModal` 950 → 1300；`.amodal-ghost` 900 → 1450；站内确认框 `.uicf-mask` 1200 → **1500**（最高，压在弹窗与幽灵之上）。
- 教程光圈 `#tutRing` 不再固定 z-index 720：`Tutorial._layerOf(target)` 取目标最外层定位祖先的 z-index，
  `_updateRing` 写 `z-index = layer + 1`（对准左下按钮 45→46、准备页按钮 48→49、窗口内元素 100→101、提示框内按钮 710→711），
  与按钮同层，窗口/弹窗/死亡界面按各自层级正常遮挡它。
- 验证：`dev/_test/layering_test.js` 全 PASS；版本 css 232 / tutorial 3 / admin-modal 13；check_versions 0/0。

## 转向对账修复（2027-01-02）
- 问题：联机（服务端权威）下 90° 转向时视野/画面一抽、移速忽快忽慢，静态 LocalNet 正常。
  根因：`_reconcile` 拿"当前预测位置"直接减"服务端权威位置"；服务端输入有延迟，权威位置天然落在
  客户端几百毫秒前走过的轨迹上 —— 直行时是沿速度方向的滞后（旧逻辑已特殊处理），转向后旧轨迹方向
  与当前速度垂直，滞后全落到"垂直走偏"上：被按 RECONCILE_RATE 往回拽，超过 RECONCILE_SNAP(120px)
  直接硬吸附（高速 /speed / Bubble 时每份快照硬吸附一次）。
- 修复（`js/game-snap.js`）：保留客户端最近 0.75s 预测轨迹 `_predHist`（位置+速度+时间，`_predT` 为模拟时间基准，
  在 `Game.update` 里累加），`_reconcile` 先把当前预测点并入轨迹，再用 `_nearestOnPredHist` 把权威位置投影到
  轨迹上（逐段三次 Hermite 还原转向弧线，再细分 4 段做线段投影）：
  纯网络延迟 → 权威点就在轨迹上，误差≈0 不校正；真走偏（推挤/击退/撞墙/状态减速）→ 距离即误差，按速率补到
  当前位置并把整条轨迹平移同样量（不重复校正）；离轨迹 > RECONCILE_HARD(400) → 硬吸附并清空轨迹。
  移除 `RECONCILE_SNAP` 垂直硬吸附阈值；所有 `_netPos = null` 的传送/复活/换图/重连/退出站点同时清空 `_predHist`，
  `_resetPlayer` 重置 `_predHist/_predT`。
- 验证：`dev/_test/turn_reconcile_test.js`（60Hz 客户端/服务端 + 60ms 上行 + 30ms 下行 + 12.5Hz 快照：
  默认速度与 /speed 10 的 90° 转向：旧对账每帧拽 1.37px / 硬吸附 338px，新对账 0.00px；真推挤 60px 仍收敛；
  脱节 >400px 仍硬吸附）全 PASS；respawn/duplicator/summon_collision/community_buttons 回归 PASS；
  版本 game 257 / game-snap 18；check_versions 0/0。

## Jungle 全部实装（2027-01-02）
- **数据**：`mobs.json` 新增 spawnable/groups.jungle（默认权重 `leafbug 3 / mantis 2 / bush 2 / firefly 1 / wasp 1 / centipede_evil 1 / ladybug_dark 1`，Golden Leafbug `leafbug_shiny` 作为独立稀有物种权重 **0.01**（其他生物的 0.01 倍，不再做概率替换））与 traits：`mantis{mantis:true}`、`bush{immovable,onHurt:'bushHurt'}`、`firefly{contactLightning,aggroMinRarity:'rare'}`、`wasp`、`centipede_evil{sizeScale1.4,hugeChain,chainArt 14_h/14_b}`、`termite_mound{invincible,immovable,mound,moundMaps 按稀有度 ant_hole1..5}`；`petals.json` 启用 13 个花瓣（root/golden_leaf/bur/cotton/monstera/bulb/battery/blood_stinger/iris/grapes/dahlia/yin_yang/rubber），`data.js` 的 `buildPetalTypes/petalStatsFor` 补对应字段。
- **状态**：`StatusFX 'armor_down'`（破甲，可叠、可为负）+ `effectiveArmor(ent)`（基础护甲+状态修正，全伤害公式统一走它）；`i18n-extra` 补键。Mantis 豌豆 1.1×玩家移速、三连发、第 2/3 发预判、命中挂 armor_down(-4 / 10s 档位随稀有度)。
- **花瓣机制**：Root 叠层护甲（每 interval 一层，受伤扣一层）、Golden Leaf 装填缩减 `goldenReloadMul`、Bur 破甲、Cotton/Rubber 伤害吸收（`Player._absorbByPetal(dmg,dtype)`，Rubber 仅 lightning）、Monstera 320 半径衰减回血光环、Bulb 拉仇恨、Battery 受击放电（chargesLeft 耗尽销毁）、Blood Stinger 生成自伤、Yin Yang 旋向反转 + 列×层排布、Dahlia 三体回血、Grapes 四向发射 + 毒、Iris 毒、Firefly 接触放电（低档被动）与 Bush Super+ 受伤召唤。
- **表现**：Leafbug/Golden Leafbug 8 腿摆动（path 0..7，牙 8/9 静止）、Mantis 6 腿摆动（0..5），腿速均 `sp * 0.07`（与移动速度成正比）；Wasp 复用 Hornet 的挂载尾针子实体 + 瞄准/转体/蓄力/发射/重装逻辑（`MobFX.register('wasp')` 指向 `HORNET_DEF` 的 init/tick/step/draw，独有尾针素材 `mob56_sting` + `56_missile` CRB + 曲线参数 `missileCurve{amp:0.85,freq:0.6}` / `missileSpeedK:1.4`）；`curve{baseAng,speed,amp,freq,t}` 在 `world.js _tickHornetProjectiles` 按正弦偏航更新；Mantis/Firefly/Wasp AI 在 `js/ai.js`；`MobFX._superSpecial` 通用 Super+ 状态机（召唤 2 只低一档子体 / 旋转弹幕），Wasp 与 Hornet 共用；`mob-shapes.js` 补 8 个形状与 14_h/14_b；新增 `assets/mobs/14_h.svg / 14_b.svg` 紫色蜈蚣。
- **白蚁丘实例世界**：`js/net/jungle.js`（mixin，已进 `server.js WORLD_SCRIPTS`）`_jungleTick` 检测踩踏 → `_enterTermiteMound` 用 `WorldSet.createInstance(base+'@'+netId)` + `transfer(..., instant=true)`（客户端 `warpTo(..., instant)` 跳过黑幕）；内部 40 只（1 overmind / 26 soldier / 8 worker / 5 baby），清场或 600s 超时 `_finishMound` 结算送回并 `removeWorld`；`worldNames()` 过滤 `@`；`game-map.js` 在 `setMap` 后立刻 `_preloadMoundMaps()` 预取 ant_hole1..5。
- **tooltip**：`ui.js` 补 Jungle 花瓣/生物字段；`tooltip.js` 新增行：花瓣 FlowerArmor/Limit/ReloadPerc/ArmorDebuff/Poison/SelfDamage（+已有 Interval/Charges/FlowerKnockback/Radius/Heal），生物 MantisPeaHealth/Damage/ArmorDebuff/Duration/Lightning/Bounces；Monstera 治疗显示 /s。
- 验证：`dev/_tmp_jungle_full.js` / `_extra.js` / `_tip.js` 全通过（白蚁丘进入/40 只/清场回收、螳螂 1.1× + 破甲、各花瓣、Super+ 召唤/弹幕、Wasp 曲线弹道、tooltip 16 项）；`check_versions.py` 0 错 0 警；真实 Node 服务端 24 图启动正常。

## Sewers 内容实装（2027-01-02）

### 数据 / 生成
- `assets/data/mobs.json`：`spawnable` 加入 `fly / roach / moth / silverfish / garbage`；`groups.sewers = roach:1, moth:1, silverfish:1, garbage:1`
  （fly 不自然生成，仅由 Garbage 产出）；traits：fly `aggroR:600 / sightR:20000`，roach `sightR:20000`，
  moth `hostility:'passive', bulbProvoked:true`，silverfish `onTick/onDeath`，garbage `speed:0, immovable:true, hostility:'passive', onTick/onDeath`。
  `data.js buildMobTypes` 支持 traits.hostility 覆盖，新增 `aggroR / bulbProvoked`；`Mob` 读取 `rs.evasion` 与 `type.aggroR`。
- `assets/data/petals.json`：启用 `poo / dust / clay / talisman / lotus`（bulb/battery/rubber 已在启用表）；
  `formation.slugs` 加 `dust`；traits：`poo(poo)`、`dust(dust+dupPerLevel+dupMaxCount7)`、`clay(clay)`、`talisman(talisman)`、`lotus(lotus+noHealth+noDamage)`。
  `behaviors-mobs.json` 5 种生物 `local.aiKey=slug/spawnable=true`，`behaviors-petals.json` 8 花瓣 `local.enabled=true`。
- 新 `js/net/sewers.js`（服务端/本地单机共用 mixin，已登记 server.js WORLD_SCRIPTS 与 index.html）：`_evadeText` 闪避白字、
  Garbage/Silverfish 周期行为、Battery 完整口径（覆盖原 jungle.js 简版并已删除旧实现）。

### 5 种生物（`js/ai.js` 注册 + `js/net/sewers.js`）
- **fly**：Garbage 产出；正弦 S 型追击（amp 1.0 / freq 3.0），被动 S 型游荡（amp 0.5 / freq 2.0）；
  aggroR 600（含目标半径），sightR 20000 保留目标；有巢时离巢 >1200 回巢（550/333≈1.65×）并清仇恨，≤600 恢复；
  巢（Garbage）死后无巢无限追击。闪避 0.6（官方导出 `evasion`，物理伤害；毒/电无视）。
- **roach**：中立；被激怒后追击速度 = `(0.75 + 1.5·sqrt(hp/maxHp)) × 玩家基础速`（满血 2.25×），游荡 0.36×。
- **moth**：被动永不反击；被玩家/召唤物打伤后沿 S 型路线逃跑（背离方向 + sin(t·3.2)·1.0），
  挑衅者死亡/离开视线（canSee 失败）后停止；被蜜或灯泡挑衅（threat 带 bulb/honey 或 tgt.honey）时主动靠近。
- **silverfish**：首次激活抱同稀有度 Garbage（`heldGarbage`/`carriedBy`，子实体不计人口）；抱时 turnRate 2、速度 0.636×，
  Garbage 绕身前随朝向旋转（主要伤害碰撞箱，immovable+清状态）；Garbage 被毁/丢失后逃跑 4s，再找表面距离 ≤320 的同稀有度
  Garbage（容差 1.1×半径和），没有则恢复普通追击；死亡释放 Garbage。
- **garbage**：静止障碍（immovable）；Common~Ultra 每 10s 产 1 只同稀有度 Fly（同时存活 ≤3、累计 ≤6，死亡 50% 再放一只）；
  Super+ 每掉 1% 生命产 1 只 Ultra Fly（最多 100 只，无存活上限）；被 Silverfish 抱起时跟随并忽略击退/状态。

### 8 种花瓣（`js/data.js` 属性 + `js/petal-effects.js` + `js/sim/player.js` + `js/net/combat.js`）
- **poo**：`Player.update` 按存活 Poo 取最大 `mobAggroRange` 缩减（不叠加）写 `aggroRangeMul`；`Mob.canSee` 按倍率缩放视距，
  花瓣被毁后恢复 1（附近敌对生物立刻可重新索敌）。
- **bulb**：`_combatTickFor` 末尾按最大半径吸引中立/敌对及 `bulbProvoked` 被动（Moth），排除 passive/障碍/无敌；
  过 `activationTicks/TICK_HZ` 才生效（注意函数内局部 `TICK_DT=SNAP_DT` 不可用）；离开范围/失效时移除 bulb 仇恨标记。
- **rubber**：`Player.recompute` 把 `flowerKnockback` 加进 `knockbackMul`（装备即生效/被毁仍在）；`Player._absorbByPetal` 用其血量
  吸收闪电伤害，溢出/被毁后转花朵。
- **battery**：`sewers.js _batteryTrigger/_batteryDischarge`：按槽位顺序、仅体伤触发；初始目标中心→边缘 ≤600，后续跳跃边缘→边缘 ≤300；
  无目标不耗充能；每次消耗 1 充能，3 发后 `_destroyPetal` 进重装填（复活恢复 3 充能）。
- **dust**：3 粒子多体；`formation` + `DUST_LAYOUTS`（3~7 紧贴环），`Player._syncPetals` 按 `mode==='reach'` 动态切轨道位与 formOff：
  normal/detect 聚成一簇（同轨道位），reach 散开成弧（各占轨道位）；Duplicator 每级 +1（封顶 7）。
- **clay**：PetalFX passive tick 按玩家实际位移累计成长（传送不计），伤害 1→20× 基础、碰撞半径 PETAL_R→30（`growK` 同步视觉），
  复活清零。
- **talisman**：`Player.recompute` 按装备槽（被毁仍生效）乘法叠乘 `evasion = 1-∏(1-flowerEvasion)`（<100%）；`Player.hurt` 对物理伤害
  掷骰闪避（毒/电/Sponge 不闪），闪避返回 false 并弹白色 Evade。
- **lotus**：`recompute` 加法累计 `poisonResist`；`_tickPoison` 先 `dps = rec.value - poisonResist`（≤0 免疫）；noHealth/noDamage 不可被毁。
- 闪避统一：`_hitMob` 对 `m.evasion>0` 的物理伤害掷骰（毒/电传 `dmgType` 绕过），被闪避直接返回 false（不扣血、不进 `pendDmg`/不弹数值），
  调 `_evadeText` 弹白色 `Evade`（en_US `UI/Damage/Evade`，0.25s 节流）；玩家闪避走 `Player.hurt` 同一 `_evadeText`。
- 悬浮框：`ui.js _showTip/_showMobTip` + `tooltip.js` 新增 Mob Evasion、Poo Mob Aggro Range、Talisman Flower Evasion、
  Lotus Poison Resistance、Battery Charges、Rubber Flower Knockback 行。
- 验证：`dev/_test/sewers_test.js` 全 PASS（数据/生成组、Moth S 型逃跑、Fly/玩家闪避与白字/无伤害数字、Poo/Lotus/Clay/Dust/Battery、
  Garbage/Fly/Silverfish、Bulb）；duplicator/respawn/turn_reconcile/summon_collision/community_buttons 回归 PASS；check_versions 0/0。
  版本：util 77 (ASSET_VER 41) / data 163 / cards 125 / ui 241 / tooltip 44 / ai 56 / petal-effects 106 / player 148 / mob 109 / combat 36 / sewers 1。

## 传送门：饰品随本体旋转 + 小地图传送门点（2027-01-02）
- `js/sim/player.js Player.draw`：`_drawAccessories` 在 `portalSpin` 时套用与 `drawFace` 完全相同的
  平移→旋转→挤压→回平移变换，Third Eye / Antennae / Starowo 等饰品在传送门里与本体一起转。
- `js/ui/minimap.js drawMinimap`：在地形之后、玩家点之前画传送门点：颜色取 `RARITIES.mythic.color`
  （#1FDBDE 天青色，兜底同色），半径 `max(2.2, dotR*0.9)`；只画可通行/会绘制的门
  （跳过 `enabled===false`、`destOnly`、`map.portalOff(pt)`，与 `drawPortals` 同口径）。
- 验证：`dev/_test/portal_minimap_accessory_test.js`（无头 Edge：饰品绘制变换 = 本体旋转/挤压矩阵；
  小地图启用门像素为 [31,219,222]，disabled / destOnly 不画）全 PASS；版本 player 149 / minimap 41。

## 花瓣手感/表现修正（2027-01-02 下午）
- **Carrot**：`orientOutward` + `artTip=0.6155`（57.svg 橙色根尖相对内容框中心）；墙反弹改用 `map.move` 真实碰撞法线做镜面反射 `v' = v - 2(v·n)n`（旧实现按 x/y 轴翻转，斜墙/墙角角度错），半径取碰撞半径；飞行 `flightRot` 每帧按速度更新 → 尖端朝外/尖端飞行。
- **Broccoli**：加入 `reachImmune` + `orientOutward` + `artTip=-1.3208`（112.svg 花球方向）；爆炸子弹 112_p1..p3 各自 `shotTips = [-90°, -81.6°, -35.8°]`，`PetalFX.artTipOf(body)` 统一按分体取尖端角（`_spawnBreakShotsNow` / `_applyNetPetalStates` / 飞行朝向更新 / `drawBody` 全部用速度方向 − 分体尖端角）。
- **素材拆分**：`keepSvgPaths(txt, keep)` + `artVariant` 把官方多体素材拆成单体：`10`（葡萄 4→1，[0,1]）、`38`（大丽花 3→1，[0,1]）、`111`（尘埃 3→1，[0]）；`cards.js` `FORMATION_LAYOUTS` 用官方实测排布：葡萄菱形 r=0.5D、大丽花三角 `(0.4414,0.0001)/(-0.4410,0.5095)/(-0.4410,-0.5092)`、尘埃三角 `(0.5330,-0.0030)/(-0.5312,0.6179)/(-0.5372,-0.6140)`，5~8 颗（葡萄）/4~6（大丽花）/4~7（尘埃）补紧凑环。D 由拆分后单件内容宽决定。
- **Blood Stinger**：加入 `formation.slugs` 并复用 `STINGER_LAYOUTS`（与普通刺完全同排布）。
- **Reach 免疫**：`reachImmune` 增加 `broccoli / bulb / root / poo / shell`（plank 原本已在）。
- **Bulb 光圈**：`drawBody` + `artOverlay`（skipSprite/overlayAnimated）画半透明黄色纯色圆 `#ffe51c`（alpha 0.28），半径 `size*0.70*(1+sin(t*2.4)*0.07)` 微微脉动。
- **Monstera 放置型**：traits 加 `detachAfter:0.5` + `reloadText:"2.5s + 0.5s"`（同 Pollen 脱轨留原地）；`combat._monsteraTick` 改为收集所有玩家活着的 Monstera 实体、按**落点位置**给 R=320 内玩家衰减回血、同一目标取最强一份（不叠加），数值乘主人 healBonus。
- **Pearl**：tether `{leash:300}`；按住攻击时从花心朝外飞到 300 停住；松手留原地（不再拉回回收）；只有距离 >300 才以玩家当前移速朝玩家跟随（步长钳到 dist-300，等价 300 隐形圆墙刮着走）；路径被墙挡住仍销毁重装；补了飞行寿命到期处理。
- **Clay**：成长依据按用户最终口径保持为**玩家移动距离**（与 wiki 一致；曾试改实体位移后已回退）；碰撞半径 `b.cr` 动态、卡面走 Tomato 同款 `skipSprite + overlayAnimated + artOverlay(drawGrowOverlay)`（`liveGrowK` 同时认 grow/clay）。
- 验证：无头 Edge 综合测试 40 项全过（素材拆分/布局/实体阵型/reach 免疫/胡萝卜尖端与斜墙反射/灯泡光圈像素/龟背竹放置与落点治疗/珍珠 300 跟随/粘土/西兰花子弹朝向）；check_versions 0/0；版本 util 79 (ASSET_VER 43) / cards 126 / petal-effects 108 / player 151 / combat 37。

## /goto-map 指令 + 静态模式教程修复（2027-01-02）
- **`/goto-map <地图>`**（管理员，与 `/tp` 同权限闸门）：立即换到指定地图，无转场黑幕。
  - 服务端：`chat-server.js` `_handleCommand` 新增分支，走 `bus.transferTo(sess, mapName, undefined, undefined, true)`；`worlds.js transferTo` 增加第 5 参 `instant` 透传给 `transfer(..., instant)`；同图返回 `SameMap`、失败 `BadMap`。
  - 客户端：`chat.js` 新增 `_gotoMap`（静态 LocalNet 下目标地图未加载时先 `loadMapAssets` + `provideMap` 再上行指令，否则直接上行）；`ADMIN_CMDS` / `ADMIN_COMMANDS` 均加入；`i18n-extra.js` 补 EN/ZH 文案（Args/Description/Usage/Done/SameMap/BadMap），指令提示自动列出。
- **静态托管教程卡在合成步**：静态/离线模式 `Account.offline=true` → 库存"无限卡"（`_invCount` 恒 Infinity、`_invSet` 不落库存），`UI._gc` 永远只有初始 1 张，`Tutorial._checkAch7` 的 `gc[k] >= 5` 永远不成立。修复：`_checkAch7` 改走 `UI._galleryCount(key)`（在线读 `_gc` 同旧口径；离线返回 Infinity 直接满足）。
- 验证：无头静态 LocalNet 9 项全过（ach7/ach8 推进 + 完成落库；/goto-map 从 training_grounds 到 jungle 且未触发 `Transition.beginWarp`、同图/坏图提示正确）；check_versions 0/0；版本 chat 43 / tutorial 4 / i18n-extra 91 / net/worlds 10 / net/chat-server 14。

## 丛林/生物调优：Wasp 子实体化 + Mantis/Carrot/腿速（2027-01-02）
- **Mantis**：`traits.mantis.chaseMult = 0.85`；`MobAI.register('mantis').init` 的 `chaseSpeed = 0.85 × PLAYER_BASE_SPEED`。
- **Carrot**：`traits.carrot.launch.speedK = 1.8`（脱轨初速 1.8× 玩家基础移速，`petal-effects` 默认 detach 读同一字段）。
- **Wasp 改为 Hornet 同款子实体**：
  - `MobFX.register('wasp')` 复用 `HORNET_DEF` 的 `facingLocked/draw/init/tick/step`，声明 `tailKey:'wasp' / projKind:'wasp' / missileSpeedK:1.4 / missileCurve:{amp:0.85, freq:0.6}`；`artSvgOf = '56_empty'`。
  - 尾针独有三角形：`prepareAssets` 把 `56.svg` 前两条 path 拆成 `mob56_sting`（viewBox 以并集包围盒中心、边长 `max(32.858,w,h)` 的正方形）与 `mob56_empty`；`MobFX.waspTail{dx,dy,axis,tipAngle,size,artKey}` 并内置实测兜底（dx 0.33778 / dy 0.33066 / tip 0.85879 / size 0.35910，服务端同样生效）；`hornetTail` 同样预置 `HORNET_TAIL_FALLBACK`。
  - 碰撞箱：`tools/gen_wasp_sting_crb.py` → `assets/custom/crbs/mobs/56_missile.crb`（24 点，r 0.62827），`CRB.MOB_FILES` 加 `'56_missile'`；`MobFX.missileCrbId/missileTipAngle` 按 `kind` 分派，`createMissile` 写 `kind`、`snapshot` 的挂载/飞行快照都带 `kind`，`combat.js` 花瓣对尾针判定与 `game.js` F3 按 `kind` 取对应 CRB/尖端角。
  - 导弹：`HORNET_DEF.step` 发射速度读 `def.missileSpeedK`，有 `def.missileCurve` 时挂 `curve`；`spawnShooterProjectile` 对 wasp 默认生成同参数 curve；`world.js` 仍按 `baseAng + sin(t·freq)·amp` 推进。Wasp `shootCd = common..epic 1.4s / legendary..eternal 1.0s`（Hornet 原档位不变）。
  - 参数口径：摆动频率 0.6（原 3.0 的 0.2×）、速度 1.4×（原 2.0× 的 0.7×）。
- **腿摆动**：Mantis（6 腿）/ Leafbug、Golden Leafbug（8 腿）`rate = sp * 0.07`（原 `3.5 + min(9, sp*0.05)`；0.05×1.4=0.07，速度 0 时停）。
- 验证：`dev/_test/jungle_tuning_test.js` 19 项全 PASS（数据/CRB/尾针 shape/collSize/挂点/同一实体/速度 1.4×/曲线 freq 0.6 amp 0.85/冷却 1.4·1.0/Hornet 基线/腿速静态核验）；sewers/duplicator/respawn/turn_reconcile/summon_collision/attr_side 回归 PASS；check_versions 0/0。
  版本：util 80 (ASSET_VER 44) / ai 57 / mob-fx 76 / sim/crb 7 / snapshot 20 / combat 38 / world 10 / game 259。

## 垃圾袋↔蠹虫绑定 + 下水道生物表现（2027-01-02）
- **垃圾袋必带蠹虫**：`mobs.json` 新增 `garbage.spawnWith = {slug:'silverfish', bind:'carry'}`、`silverfish.boundTo = 'garbage'`；`groups.sewers` 移除 silverfish（roach1 / moth1 / garbage1）。`data.js` buildMobTypes 透传 `spawnWith/boundTo`；`parseSpawnMobs` 遇到 `boundTo` 物种直接剔除（不占权重、不留空槽，其他物种密度不变；`spawnable` 保留蠹虫以便图鉴正常显示）。
- **唯一生成通道**：`world.js _addEnt` 在实体入表时若 `type.spawnWith` 且未配对，调用 `sewers.js _spawnMobWith(host)` —— 在宿主旁生成同稀有度伙伴（`isSubEntity=true` 不占人口、同阵营），`bind:'carry'` 时建立 `host.carriedBy = sf` / `sf.heldGarbage = host` 并置 `sf.sfState='carry'`。自然生成 / 兜底生成 / `/summon` 全部覆盖。
- **蠹虫不再自造垃圾袋**：删除 `_spawnSilverfishGarbage` 及其在 `silverfishTick` 首次激活时的调用；独立出现的蠹虫（如 `/summon 80`）空手 `normal`，丢失垃圾袋后仍走既有 `flee → seek 同稀有度垃圾袋` 逻辑。
- **MobFX**：`fly`(42) 翅膀 path 2/3、`moth`(53) 翅膀 path 6/7 绕翅根高频反相扑扇（`_wingFlapDraw`：fly 38rad/s ±0.38、moth 32rad/s ±0.34，用 `mob.seed` 错相）；`silverfish`(80) 6 条腿 path 0..5 绕 (55,55) 摆动 `sin(ph + i*0.7)*0.2`，相位按 `sp*0.07` 累积（与 Mantis 同系数，速度 0 停摆，与移动速度成正比）。
- 验证：无头 Edge 16 项全过（生成表无独立蠹虫、下水道 388 袋↔388 虫全部配对、/summon garbage +1 袋 +1 抱持虫、/summon silverfish 不造袋、三张分件就绪、苍蝇/飞蛾帧间像素变化、蠹虫静止不动/移动摆动且相位随速度推进）；check_versions 0/0；版本 util 81 (ASSET_VER 45) / data 165 / mob-fx 77 / net/world 11 / net/sewers 2。

## 换卡锁（2027-01-02）
- 官方口径：换卡后一段时间内不能再切换该卡槽（点按主/副槽、数字键 1~0 被忽略）；R 整排互换只要任意一列在锁定期就整体忽略（不换、不播动画）。时长 = 官方「换卡后最低装填时间」：基础 2.5s（63 tick），Reload 天赋逐级缩短（L1 2.0s/50、L2 1.5s/38、L3 1.0s/25、L4 0.5s/13、L5+ 0；取 `Talents.tier('reload', lv).params[2]`）。
- `Player`：新增 `swapLock[]`（每列剩余 tick）与 `swapLockDur`（在 `recompute` 按 Reload 等级算），`update` 按 `dt*TICK_HZ` 衰减，`_initReloads`/`resetForSpawn` 清零，`slotsAuth`/`_resizeSlots` 同步长度；`SWAP_LOCK_TICKS_BASE = 63`。
- `Game`：`_slotSwapLocked/_anySlotSwapLocked/_lockSlotSwap`；`swapSlotColumn` 锁定期内返回 false；`swapSlotRows` 任一列锁定返回 false，成功则锁全部列；`moveSlotCard`/`moveSlotToSlot` 两列任一锁定拒绝、成功锁两列；装备入槽（`moveInvToSlot`/`moveBagToSlot`/`addGalleryCard`/`moveInvToSub`/`moveBagToSub`/`moveSubToSub`）也会给该列上锁。
- 验证：无头 Edge 13 项全过（默认 63 tick、锁定期忽略、计时衰减、到期恢复、R 全列锁/任一锁整体忽略、Reload L0~L6 = 63/50/38/25/13/0/0、L5 连续切换、装备入槽上锁、拖拽跨行受限）；check_versions 0/0；版本 sim/player 153 / game 261。

## Wasp 尾针拆分修复 + F3 弹射物碰撞箱分派（2027-01-02 下午）
- **根因**：`svgPathPoints` 之前定义在 Hornet 解析的内层 `try` 里，`56.svg` 的解析块引用不到（ReferenceError 被 `catch` 吞掉）→ `mob56_sting` / `mob56_empty` 从未生成：Wasp 本体退回整张 `56`（原尾针还在），尾针绘制因 `SpriteStore.artCanvas('mob56_sting')` 为 null 退回花瓣 9（挂载 Hornet 导弹）。
  - 修复：`svgPathPoints` 提到 `prepareAssets` 外层 try 之前共用；56 解析的 `catch` 改为 `console.warn`；`bb56` 改为全 path `getBBox` 并集（原取嵌套 `<svg>.getBBox()` 得到整视口 0.28..99.6 的错误框）。
  - 56.svg 共 7 条 path：0/1 = 尾针三角 + 圆角描边，2..6 = 身体；`mob56_sting` 只留 0/1、`mob56_empty` 只留 2..6 + 不可见占位矩形。
  - 实测几何（浏览器 `getBBox`）：尾针并集包围盒 69.675..99.604 × 69.674..99.605，中心 (84.6395,84.6395)，side 32.858，tipAngle π/4；`WASP_TAIL_FALLBACK` 同步为 dx 0.32392 / dy 0.33583 / tip π/4 / size 0.35910。`tools/fit_mob_viewbox.py path_points` 修正：`m` 后多对坐标是隐式 lineto，不能每对都重置子路径起点（否则 `z` 后相对 `m` 偏移）；`tools/gen_wasp_sting_crb.py` 重生成 `56_missile.crb`（24 点，r 0.59804）。
  - `MobFX.drawMissileAt`：Wasp 素材缺失时画同形状纯色三角兜底，**不再回落到花瓣 9**；`game-net._tickMobViews` 挂点尺寸兜底用 `tailOf(m)`。
- **F3 弹射物碰撞箱**：`game.js _drawHitboxes` 之前对所有非 puff 的 `hornetProjectiles` 都调 `drawStinger`（→ `11_missile`）。改为只有 `kind === 'hornet' || 'wasp'` 走各自 CRB，其余（pea / pearl / puff 等）画圆形（`radius`）；`drawStinger` 与 `combat.js _stingerCrbFor` 去掉跨种类 `|| CRB.get('11_missile')` 回落，缺失时走圆形兜底。
- 验证：`dev/_test/wasp_visual_test.js`（无头 Edge）全 PASS：mob56_sting/empty 加载与内容、viewBox 中心/边长、waspTail 几何、Wasp 本体 56_empty、绘制素材分派（wasp→mob56_sting / hornet→花瓣 9）、F3 仅 hornet/wasp 画 24 点多边形、pea/pearl/puff 画 3 个 r=8 圆；`jungle_tuning_test.js` 全 PASS；check_versions 0/0。
  版本：util 82 (ASSET_VER 46) / mob-fx 78 / combat 40 / game 262 / game-net 6。
