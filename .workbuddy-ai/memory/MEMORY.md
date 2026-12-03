# florr2 项目长期约定

> 当前行动计划：`docs/REFACTOR_PLAN_2026-11-29.md`（问题清单 + 分阶段重构）。
> 架构契约：`docs/REFACTOR_PLAN_2026-11.md`。

## 硬规则：账户/数据库只有一个权威入口

- 账户库 = `server/db.js` 的 `AccountStore`（`node:sqlite`，单文件 `data/online.db`）。
  **不要**再加第二套账户存储或缓存；`auth_keys`（key_hash ↔ account_id 多对多）是
  身份判定的唯一事实源。
- 权限只有一处闸门：`LocalServer.prototype.isAdminSess(sessId)`。
  新增管理员能力时判断这一处，不要在客户端或消息分支里另写 `isAdmin`。
- 在线会话是持久状态的权威源：管理端改库**必须**先 `api.flush(id)` 再写库、
  再 `api.sync(id)` 灌回会话，否则下一次 flush 会把改动冲掉。
- 客户端身份只有 `Account`（`js/account.js`）；顶层 `const` 不是 `window` 属性，
  跨脚本一律 `typeof X !== 'undefined'`。

## 硬规则：全局键盘热键先问 `isTypingTarget`

`js/util.js` 的 `isTypingTarget(el)`（INPUT/TEXTAREA/SELECT/contentEditable）是**所有**
键盘入口的第一道闸：`js/game.js` 的 window keydown、`js/ui.js` 的焦点保护（吞空格/回车）、
`js/ui/tooltip.js` 的 Enter→聊天。少了它，输入框里按 W/A/S/D/C/Z/R/M/数字会被
`preventDefault()` 吃掉（表现为"某些字母打不出来"），回车会被 blur 掉导致提交失效。

## 硬规则：窗口互斥只写在一处

`UI.setWindow(name, v)` 打开窗口时**自动隐藏其它窗口**；各 `toggleXxx` 只写
`setWindow(x, !isWindowOpen(x))`。新增窗口 = 登记 `UI._windowTable()` + DOM 加一个
`.window` 节点，自动获得互斥 / Esc / `isAnyWindowOpen` 暂停。不要再手写互斥列表。

**例外只有模态弹窗**（`js/ui/admin-modal.js`）：它要盖住一切且不能被别的窗口关掉，
所以**不登记**进 `_windowTable()`，自己挂 body、自己管 z-index 栈（700+i）与蒙版。
判"有没有东西挡住游戏"仍走 `UI.isAnyWindowOpen()`；弹窗另有一条 `AdminModal.isOpen()`
闸，写在 `js/game.js` 的 keydown 里（否则蒙版挡了鼠标、热键还能穿透）。

## 硬规则：转场就是"露出/收束真实画面"，不另画一份

`js/ui/transition.js` 两个方向，`z-index:700`：

- **正向 `irisOpen({ hide })`**：全屏 canvas 涂黑 + `destination-out` 挖渐大的圆，
  孔里露出的是**下面真实的 DOM/画面**。调用方必须在 `await` 之前让被露出的内容
  已经可见 —— 顺序固定为「同步 `paint(0)` 全黑 → 隐藏旧层 → 起 rAF」，否则有真空档。
- **反向 `irisClose(el, cx, cy)`**：要收束的是准备页本身，所以用 SVG `clipPath`
  （整屏矩形 + 圆，`clip-rule="evenodd"`）贴在 `el` 上，而不是再盖一层黑幕。
  `maxR` 用 `Math.hypot(max(cx, W-cx), max(cy, H-cy)) + 24` 保证盖住四角。
- 圆心一律走 `Game._playerScreenPoint()`（与 render 同一套相机公式），不要假设屏幕中心。
- 转场期间**冻结世界**：`Game._holdWorld` 让 `render()` 跳过"未入服只铺底色"的
  提前返回；世界清理放到 `_finishReturn()`，转场开始前不动数据。

## 硬规则：数据库是唯一权威，内存只是写穿缓冲

- 每次改持久状态（背包 op / 装备 / 升级）都在**同一 tick 末尾**写库，`rev = rev + 1`。
  写库带 `expectRev` 做条件更新；`changes === 0` = 库被外部改过 → `reloadAccountState()`
  **用库覆盖会话**，绝不拿内存旧值回写。
- `profile` 请求必须能读库（`srv.loadAccountState`），`rev` 不一致就先重灌再序列化。
- 客户端零持久缓存：`localStorage` 只存身份 key，Cookie 只存界面设置；
  背包镜像只由服务端回执整份覆盖，**客户端不给自己造默认卡**。
- 允许"凭空加数"的只有 `invRequest` 的 `grant`（管理员 `/give`）。
  客户端的 `add` / `return` 必须对得上 `taken` 台账；卸装备的退料由 `syncLoadout`
  算差集后**服务端**退回并下发 `invSync`。
- 装备归属：`syncLoadout` 里主槽 + 副槽合成多重集做差，新增的卡必须能从 `taken` 扣。
  管理员 / 单机（`accountsEnabled=false`）豁免。

## 硬规则：静态托管必须黑名单敏感路径

`server.js` 的 `denyRelPath()` 是**唯一**闸门：`data|dev|docs|server|scripts|tools|node_modules`、
任何点开头的路径段、`*.db|*.sqlite|*.log|*.pem|*.key|*.env`、`*.db-wal/-shm/-journal`。
`--db` / `FLORR_DATA_DIR` 指到项目内子目录时，启动时把那个一级目录也加进黑名单。
少了它，`GET /data/online.db` 就能把整库（密码哈希 + 全部 key 哈希）下载走。

## 硬规则：代码可 pull，库不被覆盖

库路径优先级 `--db` > `FLORR_DB` > `FLORR_DATA_DIR` > `<仓库>/data/online.db`；
用环境变量指定时不再交互询问。`data/` 在 `.gitignore` 里，`scripts/deploy.sh` 只做
`git reset --hard`，**绝不 `git clean`**（`-x` 会把 data/ 清掉）。详见 `docs/DEPLOY.md`。

## 硬规则：注释只写两类

1. **特殊写法的解释** —— 不这样写就会错的地方（`k 夹在 [0,1]，不外推`、
   `必须用 simT 而不是 performance.now()`、`pointer-events:none 下监听挂 document`）。
2. **用法介绍** —— 接口怎么调、参数含义、调用顺序要求。

删除：改动历史、旧实现对比、「以前踩过什么坑」、主观评价、感慨。
判定：注释说明「现在这条代码为什么必须这样」，不是「我是怎么走到这里的」。
超过 3 行说不清的写进 `docs/PITFALLS.md`，代码里只留一行指针。

## 硬规则：单人 = 本地服务器实例

单机不是另一条代码路径，而是**把 `server.js` 换成本地实例**：同一套 `LocalServer`、
同一套会话生命周期、同一套 tick 调度，只差传输（Loopback vs WebSocket）与调度驱动。
因此禁止：`requestSync`（同步 RPC）、`netLocal/isLocal` 分支、只对远端生效的重连路径。

## 硬规则：美术只用纯色

**禁止任何渐变**（`linear-gradient` / `radial-gradient` / `createLinearGradient` /
`createRadialGradient`），全部纯色填充。血条/进度条 = 纯色填充 + 深底 `#2b2b33` + 圆角；
血量颜色走 `hpBarColor(ratio)`（连续纯色，绿→红）。需要层次感用两层纯色叠加或描边。

## 硬规则：时间单位只有 tick

`TICK_HZ = 25`、`TICK_DT = 1/25`，与服务端 `step()` 强绑定（一次 step = 1 tick）。
所有「多久一次 / 持续多久 / 冷却多长」写**整数 tick**，常量名 `*_TICKS`；
只有物理积分处才 `* TICK_DT` 换算。新增计时器直接数 tick，不累加 dt。
`SNAP_HZ/SNAP_DT` 是别名；墙钟超时（网络判定）保留毫秒。

## 硬规则：不要预处理素材

运行时**直接读原始格式**，禁止生成任何中间 `.json` / `.js`。产物与原文件不一致时，
修**读取路径**，不是重新生成产物。

- **地图**：`assets/static/maps/garden.tmj`，`loadGardenData()` 在浏览器/服务端各自解析
  （瓦片层 gzip/zlib 运行时解压）。**不存在** `garden.json` / `garden.js`。
- **语言包**：`assets/i18n/<code>/*.txt` 原文件。浏览器端 `js/i18n-load.js` 用**同步 XHR**
  （data.js 解析期就要译文）；服务端 `server.js` 的 `loadI18nPack()` 读盘解析。
  **不存在** `en_US.js` / `zh_CN.js`；变量名沿用 `window.I18N_EN` / `window.I18N_ZH_CN`。
  解析规则：`key=value` 按首个 `=` 切分；跳过空行与 `#`；key 无 `/` 时用文件名当前缀；
  `changelog.txt` 不是 key=value 格式，不读。项目自建文案唯一落点 = `js/i18n-extra.js`。
- **允许保留的一次性数据**：`assets/crbs/*.crb`（SVG 提取的碰撞箱）、`assets/mob-shapes.js`、
  `assets/registry.js`、`assets/manifest.json`（下载索引，不是运行时产物）。

## 硬规则：校验规则只有服务端那一份

密码长度（8~128）、玩家名规则（2~16、禁 `|` `,`、不以 `#` 开头、不能伪装 Guest/Admin）
**只写在 `server/db.js` 的 `validatePassword` / `validateName`**。客户端可以做**同值**预检
改善体验，但数字与正则必须与那里一致；不许另立一套（曾出现客户端判 6 位、服务端判 8 位，
文案还写"至少 6 个字符"）。要改策略就改服务端，客户端跟着同步，并同步 `UI/Account/Error/*` 文案。

## 其它

- **合成装载必须等服务端回执**：禁止「乐观改 UI 再回滚」，否则表现为「卡片点进去又退回背包」。
- **左上角状态框**：血条/等级条画在 canvas 上（三层：粒子 < 条 < 头像），头像调
  `Player.drawFace` 与本体同一份绘制代码。
