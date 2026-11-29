# florr2 引擎化重构计划（2026-11-29）

本文是**行动计划**，不是架构说明（架构契约见 `docs/REFACTOR_PLAN_2026-11.md`）。
每条问题都给出：现象 → 位置（`文件:行`）→ 根因 → 影响 → 修法 → 验收方式。

---

## 0. 怎么读

- **P0** = 会造成玩家可见错误或单人/多人行为不一致，先做。
- **P1** = 重复实现 / 特判 / 该引擎化没引擎化，做完全局变简单。
- **P2** = 体量与结构，长期收益，可分批。
- 行号以本文件写作时的代码为准，改动后可能漂移，按函数名检索。

---

## 1. 现状判定

这个项目**已经是引擎**：权威世界 `LocalServer` 与表现层分离，快照协议有单一声明（`FX_FIELDS`），
实体生命周期有唯一通道（`EntityFX`），`js/sim/*` 不依赖 DOM 且能在 Node 里跑。

但有四类**结构性债务**，它们互相咬合：

1. **单人不是"本地服务器实例"，而是"另一条代码路径"** —— `LocalNet` 是特例集合（同步 RPC、
   客户端帧驱动、无会话生命周期），不是"把 `server.js` 换成本地实例"。
2. **同一个概念有 2~4 份实现**（血条、位置插值、固定步长循环、花瓣镜像、脚本清单）。
3. **特判散落在系统代码里**（`slug === 'xxx'`、`requestSync` 分支、`netLocal` 分支）。
4. **注释与文档记录了太多"为什么"与历史**，掩盖了契约本身。

---

## 2. 目标架构：单人 = 本地服务器实例

核心原则：**只有一个权威实现，单机与联机只差"传输 + 调度"**。

```
            ┌─────────────────────────── 表现层（浏览器） ───────────────────────────┐
            │  Game（输入/相机/渲染）  UI  Chat  PetalFX  MobFX  EntityFX            │
            └───────────────▲───────────────────────────────┬───────────────────────┘
                            │ 下行：snap / evt / ack          │ 上行：input / loadout / chat / req
            ┌───────────────┴───────────────────────────────▼───────────────────────┐
            │  Transport（唯一抽象）                                                  │
            │    ├─ LoopbackTransport：进程内，直接持有一个 LocalServer 实例          │
            │    └─ WsTransport：JSON over WebSocket                                 │
            └───────────────▲───────────────────────────────────────────────────────┘
                            │ 同一套 handleMessage / step / snapshot
            ┌───────────────┴───────────────────────────────────────────────────────┐
            │  LocalServer（权威世界，唯一实现）                                      │
            │    attach(map) / start() / step(ticks) / snapshot() / handleRequest()   │
            └───────────────────────────────────────────────────────────────────────┘
```

硬约束（改造后必须成立）：

- **Transport 只做搬运**，不含业务分支：上行/下行都必须是纯数据 + Promise。
- **不存在 `requestSync`**。需要"同帧结果"的地方，改成"本地预测 + 权威回执覆盖"。
- **不存在 `netLocal` / `isLocal` 分支**。需要区分时，用能力查询（如 `transport.latencyMs`），
  不用实现类型。
- **步进调度只有一处**：`Scheduler`，输入是"真实经过时间"，输出是固定 tick 数。
  浏览器、Node 服务器、单机回放全部复用它。

---

## 3. 问题清单

### A. 单人 / 多人不统一（P0）

#### A1. 掉落物 100% 在客户端掷骰（最严重）

- **位置**：`js/game.js:854-862`（kill 事件里 `spawnMobDrops`）、`js/game.js:1542`（掷骰实现）、
  `js/net/server.js` 全文无 `drop` 相关代码。
- **根因**：服务端只广播 `{kind:'kill'}`，掉落表、数量、位置、拾取全在客户端。
- **影响**：
  - 两个人杀同一只生物，各自看到一份掉落；
  - A 拾取后 B 仍能拾取 → **同一张卡被多人各拿一份**（刷物品）；
  - `player.magician` 在客户端决定掷骰结果 → 客户端可作弊；
  - 单人模式"看起来正常"只是因为只有一个客户端。
- **修法**：
  1. 掉落表（`MOB_DROP_TABLE`）移到服务端权威：`_hitMob` 的 killed 分支里掷骰，
     产出实体进 `server.drops`（`createEntitySet('drop', idGen)`）；
  2. 快照新增 `snap.drops`（`{id, typeKey, rarity, x, y, born}`），复用 `_petalBuf` 式池化；
  3. 拾取改为 `request('pickup', { id })`：服务端校验距离/存活 → 扣实体 → `inv.add` → 回执带新背包；
  4. 客户端 `spawnMobDrops` 删除，改为按 `snap.drops` 建视图（与 mob 同一套差分）；
  5. 掉落物的入场/退场走 `EntityFX`（不新开通道）。
- **验收**：两个客户端同时看同一只生物死亡，`drops` 数量一致；A 拾取后 B 的 `drops` 下一份快照即消失；
  `dev/check_versions.py` 增加"客户端不得调用 `MOB_DROP_TABLE`"。

#### A2. `requestSync` 双路径

- **位置**：`js/net/client.js:42,96,330`；使用点 `js/game.js:250`（/tp）、`js/game.js:501`（respawn）、
  `js/chat.js:362`（`_selfName`）、`js/chat.js:369`（`_matchPlayer`）、`js/chat.js:460`。
- **根因**：单机与权威同进程，能同步取结果；联机只能异步。于是每个调用点都写两遍。
- **影响**：联机下 `requestSync` 恒返回 `undefined` → `_selfName()` 返回 `'You'`、
  `_matchPlayer()` 恒 `null` → **`/give`、`/w`、`/whisper` 在联机下全部失效**（见 E1）。
- **修法**：
  1. 删掉 `Net.requestSync` 与全部调用点；
  2. `/tp`：本地先判可行走（`map.walkableAt`，客户端已有地图）→ 乐观传送 → 发 `request('teleport')`，
     失败回执再拉回并提示；
  3. `respawn`：客户端用 `map.spawnCheckpointPoint` 预测复活点 → `request('respawn')` 回执覆盖；
  4. `_selfName()`：直接用 `window.__game.player.name`（快照已同步）；
  5. `_matchPlayer()`：用 `Game.remotePlayers`（快照里已有名字）+ 自己，删掉对服务端的同步依赖。
- **验收**：联机下 `/give`、`/w`、`/tp`、死亡复活全部正常；全仓 grep `requestSync` 为 0。

#### A3. 三份固定步长累加器，规则还不一样

- **位置**：`js/game.js:1125`（`_pump`，`MAX_STEPS=bg?90:3`，钳制后 `acc = min(acc, STEP)`）、
  `js/game.js:1143`（`start.loop`，`MAX_STEPS=3`，同上）、
  `server.js:588`（`setInterval`，`steps===3` 时 **`acc = 0`**）。
- **根因**：三处各写一遍，服务端那份钳制策略与客户端不同。
- **影响**：同一段卡顿后，单机（客户端驱动）与联机（服务端驱动）恢复的模拟时间不同；
  联机下客户端 `acc` 与服务器 `acc` 长期漂移，表现为"偶尔整体错开半拍"。
- **修法**：抽 `js/sim/scheduler.js`：
  ```js
  createScheduler({ hz = 60, maxSteps = 3, maxDt = 0.25, onStep })
  scheduler.advance(nowMs) -> steps   // 唯一钳制规则：溢出丢弃，只保留 < 1 步余量
  ```
  三处全部改为调用它；`STEP = 1 / 60` 只存在于该文件。
- **验收**：`grep -rn "1 / 60" js/ server.js` 只剩 `scheduler.js`；三端同一段假时间序列输出相同步数。

#### A4. 单机的服务端由客户端帧驱动

- **位置**：`js/net/client.js:104-119`（`LocalNet.step` 里 `this._server.step(dt)`）。
- **根因**：单机把"推进权威"塞进 `Net.step`，由渲染循环调用。
- **影响**：
  - 标签页切后台 → 客户端不跑帧 → **单机世界完全暂停**（联机不会）；
  - 客户端补步上限（3 步/帧）会直接限死服务端的模拟速度，与联机不同；
  - 服务端 tick 与客户端 tick 耦合，无法做"服务端跑 60Hz、客户端只渲染"的调试对比。
- **修法**：`LoopbackTransport` 内部持有自己的 `Scheduler`（与 Node 服务器同一份），
  由 `requestAnimationFrame` + `setInterval(…, 4)` 双保险驱动（后台也能跑）；
  客户端 `step(dt)` 只消费快照，不推进权威。
- **验收**：单机切后台 5s 再回来，世界时间推进 ≈5s（联机同样）；两端 `srv.t` 增速一致。

#### A5. 会话生命周期只有远端有

- **位置**：`js/net/client.js:65-75`（LocalNet 固定 `playerId = 0`，无 detach/reattach）、
  `js/game.js` 的 `_afterReconnect` / `returnToStartScreen` 只对 `WebSocketNet` 有意义。
- **根因**：单机把"会话"省略了。
- **影响**：单机永远走不到"掉线/重连/会话失效"分支 → 这些路径只在联机被验证，容易腐坏
  （本次 `resume` 字段、`detachedAt` 都是这样加进来的）。
- **修法**：`LocalServer` 的会话 API（`addSession / detachSession / reattachSession / purgeDetached`）
  两端共用；`LoopbackTransport` 也实现 `close()` → `detachSession` + 立即 `reattachSession`
  （模拟一次 0ms 重连），让单机**每帧都跑一遍重连路径**，路径不会腐坏。
- **验收**：单机启动时日志出现一次 `detach/reattach`；`resume` 逻辑在单机被覆盖。

#### A6. 测试/业务代码直读权威对象

- **位置**：`js/net/client.js:99`（`get debugServer()`），测试与 `_afterReconnect` 都在用。
- **影响**：权威内部字段（`sess.pendingCraft`、`player.speedMult`）被外部直接读写，
  重构服务端内部结构时全仓爆炸。
- **修法**：保留 `debugServer` 但**只在 `window.__debug` 下可用**（否则返回 `null`）；
  业务代码全部改走 `request`/快照。测试改走 `request` + 公开调试接口。
- **验收**：`grep -rn "debugServer" js/ | grep -v client.js` 为空（除 dev 脚本）。

#### A7. 两份脚本清单

- **位置**：`index.html:35-77` 与 `server.js` 的 `WORLD_SCRIPTS`。
- **影响**：新增文件必须改两处，漏一处就是运行时 `ReferenceError`（`DETACH_GRACE`、
  `en_US.js` 都踩过）。两份清单的顺序约束也不一致（服务端多 `petal-metrics.js`）。
- **修法**：单一清单 `js/scripts.js`（一个数组，标注 `browser/server/both`），
  `index.html` 用构建期展开（或 `main.js` 动态 `import`/`appendChild`），
  `server.js` 读同一个数组。
- **验收**：新增一个 `js/sim/xxx.js` 只改一处；`dev/check_versions.py` 校验清单与磁盘文件一致。

#### A8. `/give`、`/w` 在联机下失效（A2 的具体后果）

- **位置**：`js/chat.js:468-507`（`_give` 里 `_matchPlayer`）、`js/chat.js:382-388`。
- **修法**：随 A2 一起修；`_give` 的目标匹配改为"自己 + `Game.remotePlayers`"。
- **验收**：联机下 `/give <自己> basic common 5` 背包 +5。

---

### B. 重复实现（P1）

#### B1. 血条绘制有 4 份

- **位置**：`js/sim/mob.js:762`（带名字）、`js/sim/mob.js:835`（仅血条）、
  `js/sim/player.js:1881`、`js/ui/bossbar.js:154`、`js/ui.js:745`（HUD）。
- **根因**：每次新场景就抄一遍"黑框 + 灰残影 + 主条 + 无敌插值"。
- **修法**：`js/render/hp-bar.js` 导出唯一实现：
  ```js
  drawHpBar(ctx, { x, y, w, h, radius, ratio, ghostRatio, invulnA,
                   label, labelFont, labelMaxW })
  ```
  四份全部替换；`HPBAR_W/H` 与配色仍由 `mob-shape.js` / `render-util.js` 提供。
- **验收**：`grep -rn "#2b2b33" js/ | wc -l` 只在 `hp-bar.js` 出现一次。

#### B2. 位置插值有 3 套

- **位置**：`js/sim/player.js:1010`（`_netLerp`，`nA/nB + rel`）、
  `js/game.js:398-405`（远端玩家 `px/tx/bt/bdur`）、投射物（`js/game.js` 里直接 `Object.assign` 后按速度积分）。
- **影响**：三套的时间基准、延迟、外推策略都不同 → 只有花瓣被调平了，
  远端玩家仍会在瞬移（重生/传送）时插值一整段距离。
- **修法**：抽 `js/net/interp.js`：
  ```js
  interpPush(slot, { t, x, y })      // 压入样本（环形缓冲 2 帧）
  interpSample(slot, renderT) -> {x,y}
  ```
  统一 `NET_LAG = TICK_DT`、统一"k 夹 [0,1]、不外推"、统一"瞬移检测（距离 > 阈值直接吸附）"。
  花瓣的 `rel` 语义改成"锚点"参数（`anchor: 'player' | null`）。
- **验收**：远端玩家传送/复活不再出现滑动；花瓣平滑度指标（0 位移帧 / 反向次数）不退化。

#### B3. 固定步长循环 3 份 → 见 A3。

#### B4. 花瓣镜像写了两遍

- **位置**：`js/game.js:581-590`（本地玩家：`_petalNetMap` + `_applyNetPetalStates`）、
  `js/game.js:392-441`（远端玩家：另一段 `v.netPetals` 组装）。
- **修法**：抽 `mirrorPetals(owner, list)`，两端共用；键生成 `petalNetKey` 已有。
- **验收**：两处只剩一次调用。

#### B5. 世界装载两套

- **位置**：`server.js`（`loadWorld` + `buildSandbox` 67 行手列全局 + `serveStatic`）。
- **影响**：沙箱全局必须手工枚举，漏一个就是 `ReferenceError`（`DETACH_GRACE` 踩过）；
  静态服务另写一份（无 Range/缓存头，与 `python -m http.server` 行为不同）。
- **修法**：
  1. `buildSandbox` 改成 `Object.assign({}, globalThis, { window, document, ... })` +
     显式删除危险项（`process`、`require`）；
  2. 静态服务抽 `dev/static-server.js`，浏览器调试与 Node 共用同一实现。
- **验收**：沙箱里新增全局无需改 `buildSandbox`；`curl -I` 两端 MIME/缓存头一致。

#### B6. i18n 内联 fallback 字符串 81 处

- **位置**：全仓 `I18N.t('key', 'English fallback')`。
- **影响**：同一条文案在 `i18n-extra.js` 和调用点各写一份，改一处漏一处；
  键名与文案脱节时无法静态校验。
- **修法**：保留 `I18N.t(key)` 单参形式；缺失键由 `I18N` 统一回退到 `key` 并打一条开发期警告
  （`__debug` 下计数，`check_versions` 读同一份键表）。
- **验收**：`grep -rn "I18N.t('[^']*', *'" js/` 为 0。

---

### C. 特判（P1）

#### C1. 物种/花瓣特判散落在系统代码

| 位置 | 特判 | 应改为 |
|---|---|---|
| `js/net/server.js:2383` | `slug === 'ant_hole'` 受伤补员 | `mob.traits.onHurt(m)` |
| `js/net/server.js:2411` | `slug === 'ant_egg'` 碎裂复仇 | `mob.traits.onDeath(m)` |
| `js/net/server.js:1691/1714/1739/1832` | 召唤 `ant_egg/soldier_ant/baby_ant/queen_ant` | 数据表 `spawns: [{ slug, count }]` |
| `js/net/server.js:1790` | `worker_ant` 转敌对 | `mob.traits.onAllyHurt` |
| `js/net/server.js:1608/1627` | `PETAL_TYPES.find(slug==='web'/'pollen')` | 花瓣 `type.key` 常量导出 |
| `js/mob-fx.js:214/291` | 同上（pollen/wax） | 同上 |
| `js/game.js:1726` | `ultra && slug === 'basic'` | 稀有度表加 `hot` 标志 |

- **修法**：`MOB_TRAITS` / `PETAL_TRAITS` 增加生命周期钩子（`onHurt / onDeath / onAllyHurt / onTick`），
  数据里声明；系统代码只调钩子。`MobFX` 已有 `register(slug, {...})`，扩展它即可。
- **验收**：`grep -rn "slug === '" js/ | grep -v data.js` 为 0。

#### C2. 召唤物有两套标记

- **位置**：`m.faction === 'player'`（掉落/经验判定）、`m.isSummon`（生成期标记）。
- **修法**：统一为 `m.owner = 'player' | 'mob' | null` + 派生 `isSummon` getter。
- **验收**：两处判定合并为一处 `isPlayerOwned(m)`。

---

### D. 该引擎化但没有（P1/P2）

- **D1. 物种能力表覆盖不全**：`MobFX.register` 只覆盖部分物种，其余靠 `if` 散落（见 C1）。
  目标：每个物种的差异只在数据 + 一个注册项里。
- **D2. 花瓣能力与物种能力两套注册表不对称**：`PetalFX.register(slug, {...})` 与
  `MobFX.register(slug, {...})` 的钩子名不同（`drawBody` vs `draw`，`detach` vs `onDetach`）。
  目标：共用 `defineTrait(kind, slug, hooks)`，钩子名统一。
- **D3. 状态效果没有时间单位**：`StatusFX.add(ent, id, { dur })` 的 `dur` 由调用方给秒。
  目标：`durTicks`，随 F 阶段一起改。
- **D4. 掉落/拾取无权威**：见 A1。
- **D5. 事件通道无 schema**：`{kind:'kill'|'hurt'|'levelUp'|...}` 在 `game.js:850-900` 用长 if 链分派。
  目标：`EVENTS = { kill: {...}, hurt: {...} }` 声明式表 + 处理器注册。
- **D6. 容器三态**：`createEntitySet`（fields/netWebs/petalExit）、裸数组（`mobs/petals/drops`）、
  `Map`（`mobViews/hornetProjectiles`）。目标：实体容器统一为 `createEntitySet`，
  `Map` 只用于"按 id 查视图"。
- **D7. 资源清单两处**：`js/assets.js` 与 `assets/manifest.json`。目标：只留 `assets.js`
  （manifest 是下载索引，不进运行时）。

---

### E. BUG（P0/P1）

| # | 现象 | 位置 | 根因 | 修法 |
|---|---|---|---|---|
| E1 | 联机下 `/give`、`/w` 失效 | `chat.js:362/369/468` | `requestSync` 恒 undefined | 见 A2 |
| E2 | 同一掉落被多人各拿一份 | `game.js:860` | 掉落客户端掷骰 | 见 A1 |
| E3 | 合成失败时装载被清空 | `ui.js:1570`（`_craftAbort`） | 失败路径无条件 reset `st` | 失败只 `_craftFail`（覆盖库存+提示），保留 `st` 与服务端 `pendingCraft` 一致 |
| E4 | 远端复活先跳到原点再被拽回 | `game.js:501-510` | `requestSync` 拿不到 → 先本地 `resetForSpawn(null)` | 用 `map.spawnCheckpointPoint` 预测，再等回执 |
| E5 | 单机/联机卡顿后时间不同步 | `server.js:588` | `steps===3` 时 `acc = 0` | 见 A3 |
| E6 | 单机永远不验证重连路径 | `client.js:65` | LocalNet 无会话生命周期 | 见 A5 |
| E7 | 远端瞬移时插值滑一整段 | `game.js:402` | 无瞬移检测 | 见 B2 |
| E8 | 花瓣 `nA` 首次可能 `rel` 不匹配 | `player.js:660` | 首次样本用 `rel:true` 兜底 | 首帧就用 `!b.stationary` 判定 |

---

### F. 时间单位（P1，已完成约 20%）

已改：`PETAL_SELF_TURN_TICKS` / `PEAS_FLIGHT_TICKS` / `SPIDER_WEB_*_TICKS` / `DETACH_GRACE_TICKS`。

待改（**同一套规则：整数 tick，`*_TICKS` 命名，只在物理积分处 `* TICK_DT`**）：

- `js/data.js`：**36 处** `reload:` 秒值（如 `pollen: { reload: 2.0 }`）→ `reloadTicks: 50`；
  `reloadText` 保留为"展示文案"，由 `reloadTicks` 生成，不再手写。
- `js/sim/status.js`：`dur` → `durTicks`（调用点分布在 `petal-effects.js` / `mob-fx.js` / `data.js`）。
- `js/mob-fx.js` / `js/petal-effects.js`：零散秒值（`life`、`fireInterval`、`healDown.dur`）。
- `js/game.js:1125/1143`、`server.js` 的 `1 / 60` → `Scheduler` 常量。

---

### G. 体量与结构（P2）

| # | 现状 | 目标 |
|---|---|---|
| G1 | `js/net/server.js` 3164 行（世界+AI+战斗+掉落+背包+聊天） | 拆 `net/world/{spawn,combat,fields,inv,chat}.js` |
| G2 | `js/ui.js` 2565 行（HUD/窗口/拖拽/合成/背包/图鉴） | 拆 `ui/{hud,bag,craft,dex,settings}.js` |
| G3 | `js/game.js` 2458 行（输入/相机/渲染/镜像/掉落/网络健康） | 拆 `game/{loop,render,mirror,input}.js` |
| G4 | `AGENTS.md` 992 行 / 91KB（含大量历史叙述） | 拆 `docs/ARCHITECTURE.md`（契约）+ `docs/PITFALLS.md`（坑）+ 精简 `AGENTS.md`（≤200 行导航） |
| G5 | 根目录 5 个临时文件 `_b37.py` `_dom.txt` `_tmp_cmp2.{py,png}` `_v52.py` | 删除 |
| G6 | `dev/check_versions.py` 只查引用/重名/i18n | 增加：脚本清单一致性、`requestSync` 禁用、`slug ===` 禁用、渐变禁用、`1/60` 单点、注释长度上限 |

---

## 4. 分阶段实施

### 进度（2026-11-29 第一轮执行）

| 项 | 状态 | 落地方式 |
|---|---|---|
| A3 三份步进循环合并 | ✅ 完成 | 新增 `js/sim/scheduler.js`；`Game._pump` / `Game.start.loop` / `server.js` 的 `setInterval` 全部改用它；`STEP_DT` 已删，`1/60` 只存在于该文件 |
| A2 + A8 + E1 删 `requestSync` | ✅ 完成 | `Net.requestSync` 三个实现全删；`/tp` 改本地判可行走 + 异步请求；`respawn` 只发请求、位置由 `respawned` 事件搬；`_selfName`/`_matchPlayer`/`_printPlayers` 改读本地玩家表（自己 + 快照里的远端玩家）。**联机 `/give` `/w` 恢复** |
| A1 + E2 掉落权威化 | ✅ 完成（按玩家分发） | 服务端 `_distributeDrops(m)`：**每位合格玩家各自掷一份骰**，私发 `{kind:'drops'}`；`_dropClaims` 记录 `owner`，拾取只认自己的 id。门槛：`DROP_MIN_DMG_RATIO=0.03`（伤害 ≥ 生物最大血量 3%）+ `DROP_TOP_N=20`（伤害榜前 20）。实测：50% 伤害者得 2 件、10% 者得 2 件、1% 者得 0 件；id 不重叠；跨玩家认领一律 0 |
| B1 + H5 血条 4 份 → 1 份 | ✅ 完成 | 新增 `js/render/hp-bar.js` 的 `drawHpBar`；`mob.js`×2、`player.js`、`bossbar.js`、HUD 全部改为调用 |
| H1 动态卡面去重 | ✅ 完成 | 删掉 `third_eye.drawAccessory`（与 `Player._drawAccessories` 默认实现逐行等价） |
| I1 秒值改 tick | ✅ 部分 | `WEB_FLIGHT_TICKS=13`、`MOON_SPIN_TICKS=375`、`fireIntervalTicks=13`；`healDown.dur` 跨网络事件，留到 F 批次 |
| G5 根目录临时文件 | ✅ 完成 | 删除 `_b37.py` `_dom.txt` `_tmp_cmp2.{py,png}` `_v52.py` |
| HUD 血条内缩 + 粒子 | ✅ 完成 | 填充 `pad=2.5`；黑框从 `hpX=28` 起（被头像压住），**填充从 `hpFillX=46`（头像右缘）起**；粒子画布 184×120（`top:-30`）、从条上沿喷发、最后一帧强制清空 |
| HUD 排版调整 | ✅ 完成 | 名字 14.4px（1.2×）+ 黑描边；等级条 97×8（长 0.7×、高 0.5×），左缘对齐血条可见段 |
| F tick 全量 | ✅ 完成 | ① **reload**：33 处 `reload: 秒` → `reloadTicks`，`petalReloadOf` 是唯一 tick→秒 换算点；② **状态时长**：`StatusFX` 记录改 `durTicks`（整数 tick）+ `acc` 折算，`tick()` 按 tick 倒计时、与调用频率无关；`list()/get()` 派生 `dur` 秒数只给显示；协议里 `poison.dur`/`healDown.dur` → `durTicks`；`STATUS_FIELD_REFRESH` → `STATUS_FIELD_REFRESH_TICKS=6`。实测：毒 50 ticks(2.00s) → 1s 后 25 ticks → 2.2s 后过期；减疗 750 ticks(30.0s)、healMul 0.8 | `constants.js`/`scheduler.js` 提到 `data.js` 之前（index.html + WORLD_SCRIPTS）；33 处 `reload: 秒` → `reloadTicks: 整数`（漂移 ≤0.02s）；`petalStatsFor`/`petalReloadOf` 改读 `reloadTicks`，**tick→秒 只在 `petalReloadOf` 换算一次**。实测 basic 2.52 / corn 7 / shovel 15 / moon_rock 100 全部不变 |
| HUD 圆角被切平 | ✅ 完成 | 条的右缘正好落在画布边界，外描边一半被裁 -> 右端看着是扁的。条画布四周留 `cvPad=2`、CSS `-2px/188×59`、绘制用 `setTransform(dpr,…,pad*dpr)` 偏移；清屏走单位变换清整块 |
| F tick 全量 | ✅ 完成 | ① **reload**：33 处 `reload: 秒` → `reloadTicks`，`petalReloadOf` 是唯一 tick→秒 换算点；② **状态时长**：`StatusFX` 记录改 `durTicks`（整数 tick）+ `acc` 折算，`tick()` 按 tick 倒计时、与调用频率无关；`list()/get()` 派生 `dur` 秒数只给显示；协议里 `poison.dur`/`healDown.dur` → `durTicks`；`STATUS_FIELD_REFRESH` → `STATUS_FIELD_REFRESH_TICKS=6`。实测：毒 50 ticks(2.00s) → 1s 后 25 ticks → 2.2s 后过期；减疗 750 ticks(30.0s)、healMul 0.8 | `constants.js`/`scheduler.js` 提到 `data.js` 之前（index.html + WORLD_SCRIPTS）；33 处 `reload: 秒` → `reloadTicks: 整数`（漂移 ≤0.02s）；`petalStatsFor`/`petalReloadOf` 改读 `reloadTicks`，**tick→秒 只在 `petalReloadOf` 换算一次**。实测 basic 2.52 / corn 7 / shovel 15 / moon_rock 100 全部不变 |
| HUD 圆角被切平 | ✅ 完成 | 条的右缘正好落在画布边界，外描边一半被裁 -> 右端看着是扁的。条画布四周留 `cvPad=2`、CSS `-2px/188×59`、绘制用 `setTransform(dpr,…,pad*dpr)` 偏移；清屏走单位变换清整块 |
| G1 拆分 | ✅ 完成 | 全部用 **mixin**（`Object.assign(LocalServer.prototype, X)`），逐行等价、零调用点改动。`server.js` **3294 → 242 行**，拆成 8 个模块：<br>`spawn.js`(407) 区域人口/选种/落点/铺满/结构保底<br>`sys.js`(994) 每 tick 系统 + 分片战斗结算<br>`world.js`(430) 实体登记/链体粘合/场地/Hornet 导弹/幸运<br>`snapshot.js`(305) 快照组装 + 可见半径 + 醒睡分区<br>`session.js`(300) 会话/掉线保留/事件扇出/复活/传送<br>`combat.js`(245) 命中/死亡/经验/掉落/拾取<br>`chat-server.js`(223) 聊天与斜杠指令<br>`ant.js`(207) 蚁后/蚁卵/蚁穴<br>`inventory.js`(117) 背包与合成<br>提取工具：`dev/split_mixin.py`（按方法名+花括号配平自动搬迁） |
| G1 拆分 | ✅ 完成 | 全部用 **mixin**（`Object.assign(LocalServer.prototype, X)`），逐行等价、零调用点改动。`server.js` **3294 → 242 行**，拆成 8 个模块：<br>`spawn.js`(407) 区域人口/选种/落点/铺满/结构保底<br>`sys.js`(994) 每 tick 系统 + 分片战斗结算<br>`world.js`(430) 实体登记/链体粘合/场地/Hornet 导弹/幸运<br>`snapshot.js`(305) 快照组装 + 可见半径 + 醒睡分区<br>`session.js`(300) 会话/掉线保留/事件扇出/复活/传送<br>`combat.js`(245) 命中/死亡/经验/掉落/拾取<br>`chat-server.js`(223) 聊天与斜杠指令<br>`ant.js`(207) 蚁后/蚁卵/蚁穴<br>`inventory.js`(117) 背包与合成<br>提取工具：`dev/split_mixin.py`（按方法名+花括号配平自动搬迁） |
| C1 + H2 物种特判清零 | ✅ 完成 | ① `data.js` 新增 `PETAL_BY_SLUG`/`MOB_BY_SLUG` + `petalTypeOf()`/`mobTypeOf()`，替换 10 处 `XXX_TYPES.find(t => t.slug === 'yyy')`（O(1) 查表）；② 光环判定改 `petalHasAura(type, rarity)` + `PETAL_TRAITS.basic.auraUltra`；③ 蚁族特判改数据声明：`ant_hole.holeTick/onHurt`、`ant_egg.onDeath`、`worker_ant.antRole`，服务端用 `_mobHook(m, name)` 按名字分派。**全仓 `slug ===` 只剩 `data.js` 内**，`check_versions` 的物种特判警告从 12 处降到 **0** |
| C1 + H2 物种特判清零 | ✅ 完成 | ① `data.js` 新增 `PETAL_BY_SLUG`/`MOB_BY_SLUG` + `petalTypeOf()`/`mobTypeOf()`，替换 10 处 `XXX_TYPES.find(t => t.slug === 'yyy')`（O(1) 查表）；② 光环判定改 `petalHasAura(type, rarity)` + `PETAL_TRAITS.basic.auraUltra`；③ 蚁族特判改数据声明：`ant_hole.holeTick/onHurt`、`ant_egg.onDeath`、`worker_ant.antRole`，服务端用 `_mobHook(m, name)` 按名字分派。**全仓 `slug ===` 只剩 `data.js` 内**，`check_versions` 的物种特判警告从 12 处降到 **0** |
| J5 事件表 | ✅ 完成 | `game.js` 的 9 段 if/else 链 → 顶层 `EVT_HANDLERS`（以 `this = Game` 调用），`_applyEvt` 只做一次查表。实测 chat/dmg/kill/drops/teleported/levelUp 六条链路全部正常 |
| G2/G3 拆分 | ✅ 完成 | 全部用 `dev/split_mixin.py --target`（新增参数，可挂 `Game.prototype` / `UI`）：<br>**ui.js 2620 → 1390**：`ui/craft-ui.js`(682) 合成窗口、`ui/inventory-ui.js`(286) 背包、`ui/status-ui.js`(260) 状态条/卡槽/装填、`ui/dex-ui.js`(117) 图鉴<br>**game.js 2422 → 1882**：`game-net.js`(285) 网络视图、`game-snap.js`(278) 快照应用<br>实测：背包/合成/图鉴三窗口开关正常、状态条渲染正常、掉落/拾取/快照/60fps 全通、0 报错 |
| G2/G3 拆分 | ✅ 完成 | 全部用 `dev/split_mixin.py --target`（新增参数，可挂 `Game.prototype` / `UI`）：<br>**ui.js 2620 → 1390**：`ui/craft-ui.js`(682) 合成窗口、`ui/inventory-ui.js`(286) 背包、`ui/status-ui.js`(260) 状态条/卡槽/装填、`ui/dex-ui.js`(117) 图鉴<br>**game.js 2422 → 1882**：`game-net.js`(285) 网络视图、`game-snap.js`(278) 快照应用<br>实测：背包/合成/图鉴三窗口开关正常、状态条渲染正常、掉落/拾取/快照/60fps 全通、0 报错 |
| G3 拆分（第一步） | ✅ 完成 | `js/game-net.js`（285 行）：`_applyRemotePlayers/_remoteCard/_applyProjectiles/_applyEvt/_tickMobViews/_tickRemotePlayers`，mixin 到 `Game.prototype`。`game.js` 2422 → 2152 行。实测掉落/拾取/聊天/插值/60fps 全通、0 报错 |
| 蒲公英调整 | ✅ 完成 | `sizeScale 2.0`（本体+绒球+辐条+碰撞同步放大）；绒球加呼吸胀缩 + 内芯摆动动画；被打碎时退场期间强制红闪（`redA=0.75`），打中→变红→碎掉看得见；残留黑柄按序号哈希在 `[0.10, 0.35]` 之间取值（两端算同一份哈希，不需要下发），**上限仍是原来的 0.35** |
| G3 拆分（第一步） | ✅ 完成 | `js/game-net.js`（285 行）：`_applyRemotePlayers/_remoteCard/_applyProjectiles/_applyEvt/_tickMobViews/_tickRemotePlayers`，mixin 到 `Game.prototype`。`game.js` 2422 → 2152 行。实测掉落/拾取/聊天/插值/60fps 全通、0 报错 |
| 蒲公英调整 | ✅ 完成 | `sizeScale 2.0`（本体+绒球+辐条+碰撞同步放大）；绒球加呼吸胀缩 + 内芯摆动动画；被打碎时退场期间强制红闪（`redA=0.75`），打中→变红→碎掉看得见；残留黑柄按序号哈希在 `[0.10, 0.35]` 之间取值（两端算同一份哈希，不需要下发），**上限仍是原来的 0.35** |
| B2 插值统一（第一步） | ✅ 完成 | 新增 `js/net/interp.js`（`interpSnap` / `interpPush`）；远端玩家与 Hornet 投射物两段逐字相同的插值合并为一次调用，行为完全不变。实测双人：A 移动 1s，B 端采样 24 帧 **0 冻结帧**、最大帧间位移 11.5px（无瞬移）。花瓣的 `rel` 语义与 k 上限（1.0 vs 1.6）差异仍保留，作为后续对齐项 |
| J5 事件表 | ✅ 完成 | `game.js` 的 9 段 if/else 链 → 顶层 `EVT_HANDLERS`（以 `this = Game` 调用），`_applyEvt` 只做一次查表。实测 chat/dmg/kill/drops/teleported/levelUp 六条链路全部正常 |
| B2 插值统一（第一步） | ✅ 完成 | 新增 `js/net/interp.js`（`interpSnap` / `interpPush`）；远端玩家与 Hornet 投射物两段逐字相同的插值合并为一次调用，行为完全不变。实测双人：A 移动 1s，B 端采样 24 帧 **0 冻结帧**、最大帧间位移 11.5px（无瞬移）。花瓣的 `rel` 语义与 k 上限（1.0 vs 1.6）差异仍保留，作为后续对齐项 |
| H3 窗口表化 | ✅ 完成 | `_windowTable()`（bag/craft/dex/settings 各带 `onOpen`）+ `setWindow/isWindowOpen`；旧 `setXVisible` 保留为一行包装（零调用点改动）；`isAnyWindowOpen` 遍历表，新增窗口自动生效 |
| H4 地图接口 | ✅ 完成 | 圆形兜底地图补齐 `walkableAt / solidAtPoint / move`（含边界法线），与 Tiled 地图同一套接口，调用方不再需要 `typeof` 兜底 |
| B6 i18n 去内联 fallback | ✅ 完成 | 82 处 `I18N.t(k,'文案')` + 17 处 `tf` 兜底全部删除；`lang.js` 缺键改为**报一次告警**并显示 `<key>`。实测开全部窗口 + 切中文，**0 缺键告警、0 报错** |
| K 命名统一（部分） | ✅ 完成 | `RARITY_DIFF_T` → `RARITY_DIFF_THRESHOLD`（它其实是难度阈值，`_T` 易被误读成 tick） |
| H3 窗口表化 | ✅ 完成 | `_windowTable()`（bag/craft/dex/settings 各带 `onOpen`）+ `setWindow/isWindowOpen`；旧 `setXVisible` 保留为一行包装（零调用点改动）；`isAnyWindowOpen` 遍历表，新增窗口自动生效 |
| H4 地图接口 | ✅ 完成 | 圆形兜底地图补齐 `walkableAt / solidAtPoint / move`（含边界法线），与 Tiled 地图同一套接口，调用方不再需要 `typeof` 兜底 |
| B6 i18n 去内联 fallback | ✅ 完成 | 82 处 `I18N.t(k,'文案')` + 17 处 `tf` 兜底全部删除；`lang.js` 缺键改为**报一次告警**并显示 `<key>`。实测开全部窗口 + 切中文，**0 缺键告警、0 报错** |
| K 命名统一（部分） | ✅ 完成 | `RARITY_DIFF_T` → `RARITY_DIFF_THRESHOLD`（它其实是难度阈值，`_T` 易被误读成 tick） |
| G6 静态检查补齐 | ✅ 完成 | `dev/check_versions.py` 新增 `check_engine_rules`：禁 `requestSync`、禁 `1/60`（scheduler 除外）、禁渐变（含 CSS 注释剥离）、`WORLD_SCRIPTS` ⊆ `index.html`、sim 脚本漏挂警告、物种特判计数警告 |
| A1 后续（掉落进快照） | ⏳ | 现在掉落只随 kill 事件下发，中途加入的玩家看不到已有掉落；下一步把 `server.drops` 做成实体集 + `snap.drops` |
| A5 单机会话生命周期 | ✅ 完成 | `LocalNet.close()` = `detachSession(0)`；`LocalNet.join()` 先 `reattachSession(0)`，接不回才新建。实测：断开后会话仍在（`detachedAt` 有值）、重连接回同一会话、背包不变 |
| A4 单机由客户端帧驱动 | ⏸ 主动延后 | 要让单机世界在切后台时继续跑，必须把时钟放进 **Worker**（`setInterval` 在后台被节流到 1Hz，每 tick 只推进 `maxDt=0.25s`，反而比现在更差）。当前实现（客户端 `_pump` 固定步进 + `bg=true` 时 `maxSteps=90/maxDt=1.5` 追帧）在"切回来能追上"这一点上已优于定时器方案。**等 Worker 方案一并做** |
| A6 `debugServer` 收进 `__debug` | ⏸ 延后 | 已确认业务代码不读它（只有 dev/测试读），改动收益低于风险（会让测试全部需要开 `?debug`，而 `__debug` 同时开启无限库存，破坏库存类测试）。留到 P2 与 `dev/` 工具一起处理 |
| A4/A5 LoopbackTransport | ⏳ 部分 | A5 已完成；A4 见上（Worker） |
| 其余 | ⏳ 未开始 | 按下面的 P0/P1/P2 顺序 |

### P0（一致性，先做；约 1~2 天）

1. **A3** 抽 `Scheduler`，三处循环合并 → 立刻消除"卡顿后两端错拍"。
2. **A2 + A8 + E1** 删 `requestSync`，改预测+回执 → 联机 `/give` `/w` `/tp` 复活恢复。
3. **A1 + E2** 掉落权威化 → 修掉刷物品。
4. **E3** 合成失败不再清装载。
5. **G5** 删根目录临时文件。
6. **I1** 把本轮自己引入的 `fireInterval: 0.5` 等 4 处秒值改 tick（顺手，不等 F 全量）。

验收：单人/联机各跑 10 分钟，`/give` `/w` `/tp` 复活 合成 掉落 全部一致；无控制台报错。

### P1（引擎化；约 3~5 天）

7. **A4 + A5 + E6** `LoopbackTransport` 自带调度与会话生命周期 → 单人真正等于"本地服务器实例"。
8. **B1 + H5** 血条抽一份（`drawHpBar`）。
9. **B2 + E7 + E8** 插值抽 `interp.js`。
10. **A6** `debugServer` 收进 `__debug`。
11. **A7 + B5** 单一脚本清单 + 统一沙箱/静态服务。
12. **H1 + H2 + C1 + C2 + D1/D2** 特性系统统一：`art` 契约 + `defineTraits` + 物种钩子
    （**先删 `third_eye.drawAccessory` 这份纯复制**，风险最低、收益最直观）。
13. **F** tick 全量（data.js 36 处 reload 优先）。
14. **B6 + K** i18n 去内联 fallback；命名统一（`SNAP_*` 别名、`RARITY_DIFF_T`、
    `overlayAnimated`、`expire/onExpire`）。
15. **H3 + I7** 窗口表化（顺带修 `_hideTip` 一致性）。
16. **H4** 地图接口契约 + 圆形地图补齐方法。

### P2（结构；长期，可分批）

17. **D5 + J5** 事件表（`EVENT_HANDLERS`）；**D6 + J3** 容器统一；**D7** 资源清单合并。
18. **J1** `Player` 拆出镜像/绘制；**J4** `mobs/mobViews` 合一；**J2** 快照字段表。
19. **G1~G3 + J6** 三个大文件 + `data.js` 拆分（每拆一个跑一次全量回归）。
20. **G4 + J7** 文档重组（`AGENTS.md` ≤200 行）；**G6** 静态检查补齐。

---

## 5. 验收清单（每个 PR 都要过）

```powershell
python dev/check_versions.py          # 0 error
node dev/harness.js                   # ALL PASS
```

手工：

- 单人（`python -m http.server`）：入服 → 打怪 → 掉落 → 拾取 → 合成 → 升级 → 死亡复活 → 切后台 5s 回来。
- 联机（`node server.js`）：开两个窗口，验证 A1/A2/A8 的验收点。
- 两者对比：`perf.sps`、`srv.t` 增速、花瓣 0 位移帧数、`predErr` 最大值。

---

## 6. 注释规范（本次新增，写入 AGENTS.md 与项目记忆）

**注释只保留两类**：

1. **特殊写法的解释**：不这样写就会错的地方。
   例：`k 夹在 [0,1]，不外推` / `必须用 simT 而不是 performance.now()` /
   `pointer-events:none 下监听挂 document`。
2. **用法介绍**：接口怎么调、参数含义、调用顺序要求。
   例：`EntityFX.spawn(ent, kind) 之后必须由容器 sweep(dt)`。

**删除**：改动历史、旧实现对比、"以前踩过什么坑"、主观评价、`TODO 式感慨`。

判定标准：**注释描述的是"现在这条代码为什么必须这样"，不是"我是怎么走到这里的"。**
超过 3 行仍说不清的，写进 `docs/PITFALLS.md`，代码里只留一行指针。

执行方式（P2 阶段批量做，不阻塞功能）：

- 每个文件顶部注释压到 ≤5 行（职责 + 契约 + 指路）。
- 函数内注释只留"不显然的约束"，删掉过程叙述。
- `dev/check_versions.py` 增加：单行注释 > 120 字符、连续注释块 > 6 行 → warning。

---

## 7. 风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 掉落权威化改变手感 | 拾取延迟 +1 RTT | 本地乐观拾取（立即消失+入包），回执失败再还原 |
| 删 `requestSync` | `/tp` 需要同步错误 | 客户端先本地校验（地图已在本地），只有"服务端否决"才异步报错 |
| Scheduler 合并 | 补步规则变化会改变手感 | 三端先统一为"溢出丢弃、保留 <1 步"，再对比 `sps` |
| tick 全量 | 36 处 reload + 状态时长 | 分批：data.js → status → fx；每批跑回归 |
| 大文件拆分 | 全局脚本作用域，拆错就 ReferenceError | 只拆文件不拆作用域（仍用全局），按功能段迁移，每步跑全量回归 |

---

## 8. 第二轮深度审计（同类两套实现 / 疑似错误 / 建议改进）

本节是第二轮逐文件阅读的补充，编号接着上一节（H 起）。每条只写"现象 → 位置 → 判断"。

### H. 同一个目的，两套实现（最值得统一的部分）

#### H1. 动态卡面：Third Eye 与 Moon 是两套，且其中一套是纯复制

**位置**

| 环节 | Third Eye | Moon |
|---|---|---|
| 改素材文本 | `petal-effects.js:662` `artVariant()`（正则替换 SVG 里的 `fill="#e+e+e+"`） | 不用 |
| 卡面叠加 | `petal-effects.js:667` `artOverlay()`（画一颗眼珠） | `petal-effects.js:959` `artOverlay()`（整张重画） |
| 世界绘制 | `petal-effects.js:696` `drawAccessory()` | `petal-effects.js:947` `drawBody()` |
| 重画驱动 | 朝向变化（`lookAngle()`） | `overlayAnimated: true`（每 50ms） |

**判断 1（重复）**：`third_eye.drawAccessory`（696-711）与默认实现
`Player._drawAccessories`（1704-1730）**逐行等价** —— 同样的 `ACC_ART_SIZE_K`、
同样的 `cy = y - R*ACC_ART_LIFT_K + size*ACC_ART_DROP_K`、同样调 `artOverlay`。
它存在的唯一理由是"历史上先有 Third Eye，后有默认实现"，现在可以直接删掉。

**判断 2（不统一）**：四类"动态素材"能力分散在 4 个钩子上，且命名不成体系：
`artVariant`（文本补丁）/ `artOverlay`（叠加）/ `overlayAnimated`（重画频率）/ `drawBody|drawAccessory`（世界）。

**建议统一为一份契约**（`PetalFX.register` 的 `art` 子对象）：

```js
art: {
  variant(svgText)            // 静态补丁（可选，结果按 svgId 缓存）
  overlay(ctx, box, ctxState) // 卡面/世界共用的叠加层（box 已是像素坐标）
  live: 'look' | 'time' | null,   // 重画驱动：朝向 / 时间 / 静态
  world: 'accessory' | 'body' | null  // 世界层怎么画（默认 = 素材 + overlay）
}
```

`cards.js` 与 `Player` 只认这一份；`artVariant/artOverlay/overlayAnimated/drawAccessory`
全部收敛成内部实现。Moon 的"整张重画"变成 `overlay` 返回 `true` 即可（它本来就盖住素材）。

**验收**：`third_eye` 删掉 `drawAccessory` 后世界外观不变（像素对比截图）；
`PetalFX.register` 里不再出现 `drawAccessory`。

#### H2. 两套注册表钩子词汇不一致

- `PetalFX`（`js/petal-effects.js`）：`detach / flight / onHit / expire / onExpire / drawBody / drawAccessory / artOverlay …`
- `MobFX`（`js/mob-fx.js`）：`create / init / draw / drawBody / drawOver / produceField / clientTick …`

问题：

1. **同一个事件两个名字**：per-def 钩子叫 `expire`（`petal-effects.js:735`，Web 用），
   注册表分发器叫 `onExpire`（`:299`）；而命中却是 `onHit`。命名规则（`on*` = 分发器？）
   在两处相反。
2. **`MobFX.draw` 是"注册表级"的物种专用代码**（`mob-fx.js:640` 画黄蜂尾针），
   不是钩子表里的一员 —— 新物种要改注册表本体。
3. 两个注册表各自实现 `defOf`（同样的查表逻辑写了两遍）。

**建议**：抽 `js/sim/traits.js` 提供 `defineTraits(kind, slug, hooks)` 与 `dispatch(kind, slug, hook, ...)`，
钩子名统一为动词（`detach / hit / expire / drawWorld / drawCard`），物种专用代码一律进注册项。

#### H3. 四套"窗口可见性"方法

`js/ui.js:459-484`：`setBagVisible / setCraftVisible / setDexVisible / setSettingsVisible`
四个函数体几乎相同（toggle `hidden` + 关时 `_hideTip` + 开时刷新），
`isAnyWindowOpen()`（`:488`）再手工 OR 四项。新增窗口要改 3 处。

**建议**：`UI.windows = { bag: {...}, craft: {...}, ... }`，`setWindow(name, v)` 统一处理；
`isAnyWindowOpen()` 遍历表。窗口 DOM（`ui.js:272/286/307/319` 四个 `class="window hidden"`）
也用同一个 `buildWindow(title, bodyHtml)` 生成，避免四份相似模板。

#### H4. 地图接口两套实现，其中一套缺方法

- `js/map.js:67-77`（简易圆形地图）只有 `canStandAt / isInside / clampTo …`，
  **没有** `solidAtPoint`、`move`、`walkableAt`。
- `js/map.js:284+`（Tiled 地图）全都有。

调用方只能靠 `typeof map.solidAtPoint === 'function'` 兜底（如 `petal-effects.js:861` `moonBlocked`），
漏判就是运行时 `TypeError`。

**建议**：定义 `MAP_IFACE` 列表，两种地图都必须实现（圆形地图的 `solidAtPoint` 恒 `false`、
`move` 走圆形钳制）；`dev/check_versions.py` 校验两端实现齐全。

#### H5. 血条：4 份 → 见 B1（此处补充"为什么难统一"）

`mob.js:762`（带名字）、`mob.js:835`（仅条）、`player.js:1881`、`bossbar.js:154`、`ui.js:745`
的差异其实只有：**是否画名字 / 是否插值无敌色 / 宽度来源**。其余（黑框、灰残影、
圆角、主条色）完全一致 —— 参数化后可以合成一个函数，不会损失任何能力。

### I. 疑似错误（需要确认后再改）

#### I1. `MOON_SPIN_T = 15`、`WEB_FLIGHT_T = 0.5`、`fireInterval: 0.5` 违反 tick 规则

- `js/petal-effects.js:721` `WEB_FLIGHT_T = 0.5`（秒）
- `js/petal-effects.js:855` `MOON_SPIN_T = 15`（秒）
- `js/data.js:1193` `fireInterval: 0.5`（秒）—— **这条是本次改造新加的，自己违反了刚立的规则**
- `js/data.js:687/1196` `healDown.dur: 30`（秒）

**判断**：确实是 F 阶段漏网。建议随 F 一起改：`WEB_FLIGHT_TICKS = 13`、`MOON_SPIN_TICKS = 375`、
`fireIntervalTicks = 13`、`healDown.durTicks = 750`。

#### I2. `RARITY_DIFF_T` 命名误导

`js/data.js:2041` `const RARITY_DIFF_T = [0, 6, 14, 24, 38, 55, 75]` —— 这是**难度阈值**，
不是时间。项目里 `_T` 后缀已被 `*_TICKS` 规则占用，容易误读。

**建议**：改名 `RARITY_DIFF_THRESHOLD`。

#### I3. `artVariant` 用正则改素材文本

`js/petal-effects.js:662`：`txt.replace(/fill="#e+e+e+"/gi, 'fill="#111"')`。
依赖素材里恰好是 `#eee/#eeeeee` 这种写法；素材换一版就可能静默失效（眼珠变成两个）。

**建议**：改成"按元素 id/class 定位"或直接在注册项里声明 `hideParts: ['pupil']`，
由 `CardRenderer` 在解析 SVG 时按属性剔除；正则兜底只保留在注释里。

#### I4. `PetalFX.overlayAnimated` 一名两用

`petal-effects.js:153` 是**分发器方法**，`petal-effects.js:979` 是**注册项布尔标志**。
同名不同物，读代码时极易误判。

**建议**：注册项字段改名 `live: 'time'`（与 H1 的契约合并）。

#### I5. `MobFX.draw` 承担物种特例

`js/mob-fx.js:640` 的 `draw(ctx, mob, scale, alpha)` 内部直接处理 `mob.hornetMissile`
（黄蜂尾针的挂载/飞行绘制）。这不是通用绘制，是**黄蜂专用**。
新物种要在注册表里加 if，违反"物种差异只在注册项"。

**建议**：移到 `MobFX.register('hornet', { drawWorld })`。

#### I6. `Game.respawn` 远端会先本地重置再被拉走

`js/game.js:501-510`：远端拿不到 `requestSync` → `p.resetForSpawn(null)`（位置 = 地图出生点）
→ 等回执再 `resetForSpawn(r)`。中间会**闪一帧在出生点**。

**建议**：本地先用 `map.spawnCheckpointPoint` 预测（客户端有地图，同一份函数），
回执只做校正 —— 与 A2 的 `/tp` 处理方式统一。

#### I7. 窗口 `_hideTip` 的一致性靠手写

四个 `setXVisible` 各自记得调 `_hideTip`；新增窗口漏一次，关窗后悬浮框会留在屏幕上。
随 H3 一起修（`setWindow` 里统一调）。

### J. 建议改进（不是 bug，但会持续产生 bug）

#### J1. `Player` 承担了三层职责

`js/sim/player.js` 2034 行里同时有：输入/移动物理、花瓣轨道与装填、**花瓣网络镜像**
（`_applyNetPetalStates / _tickNetPetalBodies / _netLerp`）、**绘制**（`draw / drawFace /
_drawAccessory / drawWebs`）。服务端也会加载它，但服务端只用到前两层。

**建议**：把"镜像 + 插值"抽到 `js/net/petal-mirror.js`（服务端不加载），
"绘制"抽到 `js/render/player-art.js`。`Player` 只留模拟。

#### J2. 快照字段三套命名

`snap.player.{x,y,hp}`、`snap.petals[].{x,y,vx,vy,st,sm,an,cr,as,sr,dr,gen}`、
`snap.projectiles[].{x,y,vx,vy,kind,flight,stem}` —— 单字母缩写没有统一表，
新增字段时容易撞名（`as/sr/dr` 尤其难读）。

**建议**：`js/net/protocol.js` 里加 `PETAL_FIELDS` 声明表（与 `FX_FIELDS` 同款），
字段名写全（`anchorSize / selfRate / drawRot`），序列化时再压缩成短名。

#### J3. `EntityFX` 之外的容器仍有三类

`createEntitySet`（fields/netWebs/petalExit）、裸数组（`mobs/petals/drops`）、
`Map`（`mobViews/hornetProjectiles`）。裸数组的回收靠手写 `filter(EntityFX.done)`（`game.js:1410`），
漏一处就是幽灵实体。

**建议**：D6 统一为 `createEntitySet`；`Map` 只保留"按 id 查视图"的用途（`mobViews`），
`hornetProjectiles` 改为 `createEntitySet('projectile', idGen)`。

#### J4. 客户端有两份"生物列表"

`Game.mobs`（数组）与 `Game.mobViews`（Map）内容相同，只是一个用来遍历、一个用来查。
每次快照要同时维护两处（`game.js:664-673`）。

**建议**：`mobViews` 为主，`mobs` 改为 getter（`[...mobViews.values()]`）或
由 `createEntitySet` 内部维护数组。

#### J5. 升级/掉落/聊天三条事件都走同一条 `evt` 通道，但分派是长 if 链

`js/game.js:850-900` 约 50 行 `else if (ev.kind === '...')`。
新增事件要改这里 + 服务端发送处 + 可能的 i18n。

**建议**：`const EVENT_HANDLERS = { kill: fn, hurt: fn, levelUp: fn, ... }`，
分派变成一次查表；每个 handler 自带"需要哪些字段"的注释。

#### J6. `data.js` 同时是数据表、构建器和 i18n 载体

2142 行里混着：花瓣/生物注册表、稀有度数值、掉落表、等级表、`buildMobTypes()`
（带 i18n 调用）、`petalStatsFor()`。服务端与客户端都加载它，但两端只需要其中一部分。

**建议**：拆 `data/` 目录（`petals.js / mobs.js / rarity.js / drops.js / level.js`），
`data.js` 只做聚合导出。注意：**必须保持经典脚本全局作用域**（不引入模块系统），
只是文件变多。

#### J7. `AGENTS.md` 992 行，已经无法当"入口文档"用

**建议**：`AGENTS.md` ≤200 行（只放：怎么跑、目录、硬规则、去哪查）；
契约类内容进 `docs/ARCHITECTURE.md`；坑进 `docs/PITFALLS.md`（已建）。

### K. 命名 / 契约不一致（低风险，但影响阅读）

| 现状 | 问题 | 建议 |
|---|---|---|
| `SNAP_HZ / SNAP_DT` | 与 `TICK_HZ / TICK_DT` 同义 | 全部改用 `TICK_*`，别名删除 |
| `RARITY_DIFF_T` | `_T` 被误读成 tick | `RARITY_DIFF_THRESHOLD` |
| `overlayAnimated` | 方法名与标志同名 | `live: 'time'` |
| `expire` / `onExpire` | 钩子与分发器命名相反 | 统一 `expire` |
| `drawAccessory` / `drawBody` | 世界绘制的两个入口 | 统一 `drawWorld` |
| `netLocal` / `isLocal` | 实现类型泄漏到业务 | 能力查询替代 |
| `MOVE_MULT` / `ROT_SCALE` | 已被 `speedMult/rotScale` 取代 | 删除全局 |

### L. 第二轮验收补充

- [ ] `third_eye` 不再有 `drawAccessory`，世界/卡面外观不变（截图对比）。
- [ ] `PetalFX.register` 的键集合收敛为 H1 的 `art` 契约，`grep "artVariant\|drawAccessory"` 只在 `cards.js`/`Player` 内部出现。
- [ ] 圆形地图与 Tiled 地图都实现 `MAP_IFACE`，`grep "typeof map.solidAtPoint"` 为 0。
- [ ] `grep -rn "_T = \|_T="` 只剩 `*_TICKS`。
- [ ] `MOON_SPIN_TICKS` 等 4 处秒值改为 tick 后，月石自转一圈仍是 15s、蛛网仍是 0.5s 落地（行为对比）。

---

# 重构完成后的架构（2026-11-29 收尾）

## 文件划分

| 层 | 文件 | 职责 |
|---|---|---|
| 数据 | `js/data.js` | 注册表 -> 类型表；`MOB_TRAITS`/`PETAL_TRAITS` 声明全部物种差异；`petalTypeOf`/`mobTypeOf`/`petalHasAura`/`petalReloadOf` 是唯一取值入口 |
| 规则 | `js/sim/constants.js` | 所有常量（时间一律 `*_TICKS`，秒只出现在物理积分处） |
| 规则 | `js/sim/scheduler.js` | **唯一**的固定步长时钟（`1/60` 只在这里出现） |
| 规则 | `js/net/protocol.js` | `FX_FIELDS` 表现字段表 + 生成参数 |
| 模拟 | `js/sim/*.js` | `player` / `mob` / `physics` / `status` / `exit` / `crb` / `drops` |
| 服务端 | `js/net/server.js`（242 行） | 只留 constructor / start / `_autoInit` / `handleRequest` |
| 服务端 | `spawn` `sys` `world` `snapshot` `session` `combat` `chat-server` `ant` `inventory` | 按职责 mixin 到 `LocalServer.prototype` |
| 客户端 | `js/game.js`（2152 行） | 主循环 / 相机 / 本地预测 |
| 客户端 | `js/game-net.js` | 网络视图应用（快照收养 / 插值 / 事件分派） |
| 客户端 | `js/ui.js`（2620 行） | 窗口表 / HUD / 背包与合成界面 |
| 客户端 | `js/net/client.js` / `interp.js` | 传输层（LocalNet / WebSocketNet）+ 插值唯一实现 |

## 三条硬规则（有检查兜着）

1. **禁同步 RPC**：只有 `request()`（Promise）。`check_versions` 报错。
2. **时间只数 tick**：`1/60` 只在 `scheduler.js`；`reload` / 状态时长 / 各种间隔都是整数 tick。
3. **美术只用纯色**：禁一切渐变。`check_versions` 报错。

## 物种差异的唯一落点

- 新增一个物种的**行为**：`MOB_TRAITS[slug]` 加字段（`onHurt` / `onDeath` / `holeTick` / `antRole` / `puffSalvo` / `queen` / `hole` …），
  引擎侧只读字段、只按名字调钩子（`_mobHook`）。`grep "slug ==="` 在 `js/data.js` 之外为 **0**。
- 新增一个物种的**生成权重**：`MOB_GROUPS` 或生成区字符串；全图附加权重在 `SPAWN_GLOBAL_BONUS`。

## 已知遗留（不影响游玩）

- 花瓣插值 `k` 上限 1.0、远端玩家/投射物 1.6 —— 两套口径并存，需真人手感对比后再统一。
- `ui.js` / `game.js` 还可继续按窗口/子系统拆；拆分工具 `dev/split_mixin.py` 已就绪。
- 掉落只随 kill 事件私发，不进快照（中途加入的玩家本来也没有属于自己那份，语义正确）。
