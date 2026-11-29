# florr2 项目长期约定

> 当前行动计划：`docs/REFACTOR_PLAN_2026-11-29.md`（问题清单 + 分阶段重构）。
> 架构契约：`docs/REFACTOR_PLAN_2026-11.md`。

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

## 其它

- **合成装载必须等服务端回执**：禁止「乐观改 UI 再回滚」，否则表现为「卡片点进去又退回背包」。
- **左上角状态框**：血条/等级条画在 canvas 上（三层：粒子 < 条 < 头像），头像调
  `Player.drawFace` 与本体同一份绘制代码。
