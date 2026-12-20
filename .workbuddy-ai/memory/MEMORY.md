# florr2 项目长期记忆（要点）

> 每次会话先读这里。每日细节见同目录 `YYYY-MM-DD.md`。

## 铁律（详见 AGENTS.md）
- 不改共享引擎；新能力走数据表/能力字段/已有通道。纯色禁渐变；时间单位 tick（*_TICKS）。
- 不预处理素材；快捷键先问 `isTypingTarget`；窗口互斥只写 `UI.setWindow`。
- 改完跑 `python dev/check_versions.py` 并 bump `index.html` 的 `?v=N`。
- 用户说"先别推送"：只本地改，不 commit/push（工作区有其它未提交 WIP）。

## 天赋系统（当前实现状态）
- 布局在 `js/ui/talents-ui.js`：`_treeGraph()`（节点带 kids）→ `_treeLayout(W,H)`（360° 极坐标圆盘：Rmax=cy-36，R0=102，MIN_D=80/1500 轮排斥松弛 → 实测最小圆心距 79.68、maxR=416、topEdge≥2.2px）→ `_place()`（`ang=phi+rot`，x=cx+sin(ang)*r，y=cy-cos(ang)*r，无夹取，溢出由 `overflow:hidden` 裁剪）。窗口挂在 `#ui` 内（随 `--ui-k` 等比缩放）；`_place` 按视觉尺寸写 560×560 布局尺寸。
- 可买高亮：`_buyCost(key,lv,levels)` 与服务端 `talentsBuy` 的 `raise()` 同口径；`_apply` 用 `need<=available` 点亮 `next`。
- 左下 Body 数值：`_apply` 里 recompute 后立即 `_syncBody()`；Health 天赋 `talentHpMul` 在 `Player.recompute()` 里按倍率差立刻缩放 maxHp/hp（`_tickSoil` 目标与 `server.js` 入服血量也乘它）。
- Canvas 2D 上下文丢失自愈：`js/util.js` 的 `CanvasGuard`（contextlost/contextrestored + 哨兵画布自检）；各模块 `onRecover` 清缓存重画（SpriteStore/CardRenderer/map `_mmCache`/drops/UI/天赋粒子）。
- UI 缩放：`UI_BASE_W/H = 1280×720`，几何平均 sqrt((W/1280)*(H/720))，夹 0.65~1.6；`#ui` 挂 zoom，playerHud/minimap/死亡面板/talents 都吃 `--ui-k`。

## 官方天赋盘参考模型（2026-12-20 从官方录屏逐帧拟合，待实现）
- 数据：`dev/_test/_official_talents_blobs.json`（204 帧、每帧节点圆心/半径/颜色；视频 698×666，根固定在 (345.3,593.3)，节点直径≈76px）。
- 运动：滚轮给角速度冲量，绕根旋转带惯性与指数摩擦：速度每 0.1s 衰减 ≈0.55~0.6 倍（τ≈0.18s，k≈5.4/s），约 0.6~0.9s 停稳；每档滚轮约加 40~90°/s。
- 几何（拟合平均误差 1.09px）：屏幕角 `a = φ0 + θ`（同帧所有节点 Δa 相同）；屏幕半径 `r = r0 * g(|a|)`，`g=1 (|a|≤40°)`，`g = 1 + 0.38*clamp((|a|-40)/50,0,1)^1.75`（60°≈1.08、70°≈1.15、80°≈1.26、90°≈1.38）。即节点转到左右水平方向被向外拉远→那里间距变大（用户："离那里越近间距反而越大"）；|a|>90° 落到根下方被窗口裁掉。
- 虚线：父子节点屏幕坐标间直线虚线，随形变一起转/弯（角度随节点变）。
- 官方树结构：节点聚成"天赋簇"（每天赋各级围绕 hub 成扇形），边长≈90~150 视频px（≈85~120 布局px），簇间有空隙，所以同时只见 9~19 个节点；窗口边缘直接裁切节点（无夹取）。
- 待做：把 g(a) 径向拉伸 + 惯性摩擦旋转实现进 `_place`/滚轮；验证 g 下任意旋转角最小间距仍 ≥68；可选：把 97 节点布局重排成官方式树簇以降低可见密度。
