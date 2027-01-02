# florr2 项目长期记忆（要点）

> 每次会话先读这里。每日细节见同目录 `YYYY-MM-DD.md`。

## 铁律（详见 AGENTS.md）
- 不改共享引擎；新能力走数据表/能力字段/已有通道。纯色禁渐变；时间单位 tick（*_TICKS）。
- 不预处理素材；快捷键先问 `isTypingTarget`；窗口互斥只写 `UI.setWindow`。
- 改完跑 `python dev/check_versions.py` 并 bump `index.html` 的 `?v=N`。
- 用户说"先别推送"：只本地改，不 commit/push（工作区有其它未提交 WIP）。

## 天赋系统（当前实现状态）
- 布局在 `js/ui/talents-ui.js`：`_treeGraph()`（节点带 kids）→ `_treeLayout(W,H)`（360° 极坐标圆盘：Rmax=cy-36，R0=102，MIN_D=80/1500 轮排斥松弛 → 实测最小圆心距 79.68、maxR=416、topEdge≥2.2px）→ `_place()`（`ang=phi+rot`，x=cx+sin(ang)*r，y=cy-cos(ang)*r，无夹取，溢出由 `overflow:hidden` 裁剪）。窗口挂在 `#ui` 内（随 `--ui-k` 等比缩放）；`_place` 按视觉尺寸写 560×560 布局尺寸。
- 可买高亮：`_buyCost(key,lv,levels)` 与服务端 `talentsBuy` 的 `raise()` 同口径；`_apply` 用 `need<=available` 点亮 `next`。Luck 天赋已移除（17 天赋/88 节点）；Duplicator 标 `disabled` 强制灰锁（UI+服务端拒绝）；Magnetism→掉落拾取半径 `pickupBonus`；换卡锁 `swapLock`（基础 2.5s=63 tick，Reload 天赋 L1~L5 缩到 2.0/1.5/1.0/0.5/0s；锁定期内该列切换与 R 整排互换被忽略）；Second Chance 走 `InvulnFX.add('secondChance')`+HUD 金色血条+重生清冷却。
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
- 偏移格编辑模型（2027-01-01，commit 7c4732a）：取消整格/偏移格双模式与自动侵蚀；每层只维护 `pat`，编辑单位 = **偏移格**（1 瓦片大小、中心在瓦片角点、偏移半格），`paintOffsetCell` 按角色处理 4 象限（地面清上方+铺地面 / 墙体清同象限非地面 / 叠层清上方）+ `trimAfterClear` 收敛对角 + `bucketFillQuad`；笔刷 1/2/3/5 偏移格、网格画在瓦片中心；对象取消格点吸附（自由 1px）；材质汉化读 florr2 `assets/static/i18n/{zh_CN,en_US}/materials.txt`（67 项）；材质面板 `mat.complete = !mat.fragment`：只隐藏大材质碎片（rim/shelf/welt/breach 及零碎单张），完整地面（desert/grass2/shipwreck_mahogany/shipwreck_weathered）与密道叠层（foliage/vine/seaweed/vent/root/tumbleweed）正常显示（37ad287）。不同种地面接壤走半格锯齿衔接：`snapGroundPat` 吸附半格图案 + `trimAfterClear(clearedBits)` 换半格 + `paintOffsetCells` 批量落笔；方向感知（竖着画落左右半格 9/6、横着画落上下半格 12/3）靠地面层 `raw` 期望占位 + app 传 `dir`（c60de3b，`test/ground-test.js`）。花叶装饰选择器 / 智能花叶已在此前提交（a4c8ce2 / b4a6ffc）。

## 性能铁律（2027-01-01 第二轮优化后）
- `.window.hidden` 必须 `visibility:hidden`（淡出 0.3s 后切换）：否则几百张卡牌 canvas 常驻层树合成，帧率掉到个位数。
- 加载动画 Worker 必须在 `hideLoading` 里 `UI._stopLoadAnim()` 终止；`#uiOverlay` 画布平时只覆盖小地图区域（悬浮框出现才全屏）。
- 地形走 `js/map.js` 静态缓存 `_tileCaches`（1:1 设备像素 blit，移动 55% 视口才重建）；细节见 `2027-01-01.md`。


## ant_hell 内容实装（2027-01-01）
- **detect 模式 = 防御姿态**（Yucca 按 `healStance='detect'` 回血，看装备栏，花瓣碎了也继续）。
- 新花瓣 10 个（amulet/tomato/compass/relic/broccoli/yucca/triangle/carrot/plank/bone）已启用：
  护盾（Amulet：上限 maxHp、2%maxHp/s 衰减、HUD 白色窄条覆盖血条、快照 player.shield）；
  Relic（生命 +% 乘算、灵能连接 2000 同阵营均摊、Eternal 光环、Ant Egg→soldier_termite）；triangle 叠加伤害（3 ultra=9477）等。
- 新生物 10 种（fire_ant_* 5 + termite_* 5）已入 spawnable/traits/AI/AntArt/ant.js（破蛋复仇、蚁后孵卵参数化、
  白蚁卵激怒、overmind Super+ 禁槽 4s）；ant_hell 生成 1632 实体。
- 细节见 AGENTS.md「ant_hell 内容实装」与 2027-01-01.md。


## ocean 全部实装（2027-01-01）
- Oracle 已彻底移除（ocean.tmj 生成区 + behaviors-mobs 条目；以后也不实装）。
- ocean 组 = crab/jellyfish/bubble/shell/starfish/sponge 等权 + leech 0.3× + ant_soldier_diver 0.01×。
- 新花瓣 16（claw/sand/air/bubble/jelly/lightning/sponge/coral/fang/pearl/shell/magnet/starfish/salt/conch/dead_leaf）已启用；
  新生物 9（crab/bubble/jellyfish/sponge/leech/shell/starfish/hermit_crab/ant_soldier_diver）已入 spawnable/AI/ocean.js；
  ocean 实测生成 1327 实体。细节与简化项见 AGENTS.md「ocean 内容实装」与 2027-01-01.md。


## ocean 全部实装（2027-01-01）
- Oracle 已彻底移除（ocean.tmj 生成区 + behaviors-mobs 条目；以后也不实装）。
- ocean 组 = crab/jellyfish/bubble/shell/starfish/sponge 等权 + leech 0.3× + ant_soldier_diver 0.01×。
- 新花瓣 16（claw/sand/air/bubble/jelly/lightning/sponge/coral/fang/pearl/shell/magnet/starfish/salt/conch/dead_leaf）已启用；
  新生物 9（crab/bubble/jellyfish/sponge/leech/shell/starfish/hermit_crab/ant_soldier_diver）已入 spawnable/AI/ocean.js；
  ocean 实测生成 1327 实体。细节与简化项见 AGENTS.md「ocean 内容实装」与 2027-01-01.md。

## 主题材质（savana / gobi）
- `tools/gen_savana_theme.py`（热带草原：枯黄草地 + 棕红砖缝石墙）与 `tools/gen_gobi_theme.py`（戈壁：desert 地面改棕红 + 自绘灰风化岩墙，无砖缝）各产 28 张纯色 SVG + tsj（19 装饰 + 5 地面 + 4 墙）。**只保留材质**：tmj 示例地图、spring 门、地图名 i18n 已删除；生成器默认不建图（`--with-map` 才建）。装饰全俯视、无茎无根；墙碰撞多边形随 EDGE 折线走。
- ocean 表现（2027-01-01 晚）：Jellyfish/Crab/Starfish 仍用原素材，`mob-fx.js` 通用分件（`_partRec/_partPoint/_partFrame` 按 path 拆层绕铰链旋转；starfish 用 5 腕胶囊裁剪按血量缩短）；Leech 自绘整条平滑黑条（快照 `lead/chainNext`，仅链头画、仅头节血条）。拾取：客户端进入范围即发 pickup，服务端 `DROP_CLAIM_PAD=260`。Broccoli=3 体阵型叠放；Tomato 卡面 live overlay。

## Jungle 全部实装（2027-01-02）
- 9 生物 + 13 花瓣已启用；`armor_down` 状态 + `effectiveArmor(ent)` 统一走护甲修正；螳螂豌豆 1.1×玩家移速 + 破甲。
- Golden Leafbug = jungle 组独立权重 0.01（非概率替换）；紫色蜈蚣 = 传统蜈蚣同通道多节链（14_h/14_b 改色 + 数据）。
- 白蚁丘 `js/net/jungle.js`：`WorldSet.createInstance(base+'@'+netId)` + `transfer(..., instant)` 进实例世界（40 只白蚁），清场/600s 回收；`worldNames()` 过滤 `@`。
- Super+ 通用状态机 `MobFX._superSpecial`（召唤 2 子体 / 旋转弹幕），Wasp 与 Hornet 共用；Wasp 曲线导弹 `curve{baseAng,speed,amp,freq,t}`。
- tooltip 属性行已补 Jungle 花瓣/生物字段（Monstera 治疗 /s）。细节见 AGENTS.md「Jungle 全部实装」与 2027-01-02.md。

## 花瓣手感/表现修正（2027-01-02 下午）
- 多体素材拆分统一走 `PetalFX.artVariant` + `keepSvgPaths`（10/38/111 只留单件），`cards.js FORMATION_LAYOUTS` 按官方实测排布（葡萄菱形 r=0.5D、大丽花/尘埃三角坐标）。
- 胡萝卜/西兰花 `orientOutward + artTip`（0.6155 / -1.3208），西兰花子弹各自 `shotTips` 经 `PetalFX.artTipOf(body)` 取尖端角；胡萝卜墙反弹 = `map.move` 法线镜面反射。
- 珍珠 `tether{leash:300}`：放出去到 300 停，松手留原地，>300 才以玩家移速跟随；龟背竹放置型（detachAfter 0.5）按落点治疗、不叠加；粘土按玩家位移成长 + 动态碰撞/卡面；灯泡半透明黄圈脉动；blood_stinger 复用 STINGER_LAYOUTS。

## /goto-map 与静态教程修复（2027-01-02）
- `/goto-map <map>`（管理员）：`chat-server` 调 `bus.transferTo(..., instant=true)`，客户端 `chat._gotoMap` 在静态 LocalNet 先加载地图并 provideMap；无黑幕立即换图。
- 静态离线模式库存无限（`Account.offline`）导致 `UI._gc` 不增长：`Tutorial._checkAch7` 改用 `UI._galleryCount`（离线 Infinity 直接满足），教程不再卡在合成步。

## 垃圾袋↔蠹虫绑定（2027-01-02）
- `garbage.spawnWith={slug:'silverfish',bind:'carry'}` + `silverfish.boundTo='garbage'`；`world._addEnt` 统一在垃圾袋入表时调 `sewers._spawnMobWith` 生成同稀有度抱持蠹虫（子实体不占人口）；`parseSpawnMobs` 剔除 boundTo 物种（不占权重）；蠹虫不再自造垃圾袋。
- MobFX：fly/moth 翅膀高频反相扑扇；silverfish 6 腿同 Mantis 相位/幅度且速度成正比。
