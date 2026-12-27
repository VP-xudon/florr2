# florr2 项目长期记忆（要点）

> 每次会话先读这里。每日细节见同目录 `YYYY-MM-DD.md`。

## 铁律（详见 AGENTS.md）
- 不改共享引擎；新能力走数据表/能力字段/已有通道。纯色禁渐变；时间单位 tick（*_TICKS）。
- 不预处理素材；快捷键先问 `isTypingTarget`；窗口互斥只写 `UI.setWindow`。
- 改完跑 `python dev/check_versions.py` 并 bump `index.html` 的 `?v=N`。
- 用户说"先别推送"：只本地改，不 commit/push（工作区有其它未提交 WIP）。

## 天赋系统（当前实现状态）
- 布局在 `js/ui/talents-ui.js`：`_treeGraph()`（节点带 kids）→ `_treeLayout(W,H)`（360° 极坐标圆盘：Rmax=cy-36，R0=102，MIN_D=80/1500 轮排斥松弛 → 实测最小圆心距 79.68、maxR=416、topEdge≥2.2px）→ `_place()`（`ang=phi+rot`，x=cx+sin(ang)*r，y=cy-cos(ang)*r，无夹取，溢出由 `overflow:hidden` 裁剪）。窗口挂在 `#ui` 内（随 `--ui-k` 等比缩放）；`_place` 按视觉尺寸写 560×560 布局尺寸。
- 可买高亮：`_buyCost(key,lv,levels)` 与服务端 `talentsBuy` 的 `raise()` 同口径；`_apply` 用 `need<=available` 点亮 `next`。Luck 天赋已移除（17 天赋/88 节点）；Duplicator 标 `disabled` 强制灰锁（UI+服务端拒绝）；Magnetism→掉落拾取半径 `pickupBonus`；Reload 换卡缓冲 `talentSwapDelay`(2.5→0)；Second Chance 走 `InvulnFX.add('secondChance')`+HUD 金色血条+重生清冷却。
- 左下 Body 数值：`_apply` 里 recompute 后立即 `_syncBody()`；Health 天赋 `talentHpMul` 在 `Player.recompute()` 里按倍率差立刻缩放 maxHp/hp（`_tickSoil` 目标与 `server.js` 入服血量也乘它）。
- Canvas 2D 上下文丢失自愈：`js/util.js` 的 `CanvasGuard`（contextlost/contextrestored + 哨兵画布自检）；各模块 `onRecover` 清缓存重画（SpriteStore/CardRenderer/map `_mmCache`/drops/UI/天赋粒子）。
- UI 缩放：回到原始口径 `uiK = max(1, min(1.6, min(W/1920, H/1080)))`（1080p 及以下 = 1.0，卡槽 54px×0.9=48.6px、左上 HUD 184×55 原始尺寸；2K=1.33、4K=1.6）；`#ui` 挂 zoom，playerHud/minimap/死亡面板/talents 都吃 `--ui-k`。1280×720 几何平均基准会把 1080p 放大到 1.5 倍（用户反馈过大），已废弃。

## 官方天赋盘参考模型（2026-12-25 已实现：轮盘/展开器，见 2026-12-25.md）
- 数据：`dev/_test/_official_talents_blobs2.json`（255 帧全量节点）、`_official_theta.json`；官方窗口 698×666，根 (345.3,593.3)，节点直径≈76（我们按比例 64）。
- 运动（用户口径 + 录屏拟合）：滚轮冲量 + 惯性指数摩擦 k≈3.2/s；不是 360° 刚体转盘，而是“轮盘/展开器”：
  `s=wrap(phi+rot)`，`sc=clamp(s, ±135°)`（左下45°~右下45° 两端为压缩点，超出部分压在两端堆叠），
  `a = 135°·sin(π·sc/270°)`（中心速度×1.57，两端速度 0），`r = r0·G(|a|)`，`G=1+0.59·clamp((|a|-34.5)/65.5,0,1)^2.3`。
  实现参数：`WHEEL_K=0.0075`、`SPIN_FRICTION=3.2`、`SPIN_MAX=6.5`。
- 虚线：`_treeGraph()` 按每级真实 `tier.req` 建父子树（链式/星形 hub/跨天赋分叉），直线虚线连节点屏幕坐标。
- 布局：10 根分支各占独立扇区（2° 间隔），区间内松弛（MIN_D=73/EDGE_MAX=140/PUSH=0.4/1200 轮），链式节点左右交替；实测连线交叉 0、最小可见圆心距 71.3、顶部不溢出、同屏可见 23~27（平均 24.8）、布局≈100~170ms 缓存。
- 有限行程（2026-12-26）：`_tl.rotMin=FAN-phiMax`、`rotMax=-FAN-phiMin`（≈[-220.7°,-140.2°]）；`_place` 的 s 不回绕；端点橡皮筋 `OVER_MAX=0.16rad`、阻力 `0.05/(1+over/0.03)`、松手 140ms 后弹簧(k=260,c=22)弹回；`open()` 初始 `_rot=lim.min`。
- 死亡/濒死晕影（2026-12-26）：`UI._newVignette/_paintVignette` 径向 canvas 暗角（椭圆距离 alpha，死亡 0.18→0.94、濒死 0.08→0.82），不再用 inset box-shadow（会呈方框）。

## 地图编辑器（已独立）
- 独立仓库 `D:\VP-xudon\florr-map-editor` → https://github.com/VP-xudon/florr-map-editor ，在线版 https://vp-xudon.github.io/florr-map-editor/ （GitHub Pages 静态，浏览器内选 assets 文件夹、保存=下载 tmj）；本地 `node server.js --port 8091 --assets <assets>` 可直存磁盘。florr2 内 `map-editor/` 已删除，`AGENTS.md` 已更新指向；细节见 `2026-12-26.md`。沙箱内推送走 GitHub REST API（github.com 不可达，api.github.com 可用）。
- 在线素材库（2026-12-26 晚）：启动页可选「在线素材库（florr 官方 CDN · 即取即用）」——从 `static.florr.io/<versionHash>/`（CORS *）拉全部 13 个 tsj + 29 张官方地图（多瓦片库），只读（徽章 + 保存=下载 tmj，服务端 save 拒绝在线库）；版本号静态模式读 `official.json`（脚本+Actions 定时刷新，被 Cloudflare 拦时保留旧快照）、本地服务走 `/api/editor/official` 实时抓。`test/online-test.js` / `online-static-test.js` 全过。
