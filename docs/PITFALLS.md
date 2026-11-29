# 已知陷阱（PITFALLS）

每条 = **会出错的现象** + **必须怎么写** + 代码位置。代码里只留一行指针，细节在这里。
不记录改动历史，只记录"现在还会咬人"的约束。

---

## 时间 / 时钟

- **固定步长累加器不能各写一份**：服务端 `steps===3` 时把 `acc` 清零，客户端保留 `<1 步`，
  同一段卡顿后两端时间错开。→ 统一走 `docs/REFACTOR_PLAN_2026-11-29.md` A3 的 `Scheduler`。
- **插值时间基准必须是模拟时钟**：同一渲染帧里连跑 2~3 步时 `performance.now()` 完全相同，
  插值不前进 → 一半步数是 0 位移、下一帧补两步（看起来像低刷新率）。
  用 `player.simT`（每步 `+dt`）。位置：`js/sim/player.js` `_netLerp`。
- **花瓣插值延迟必须正好一份快照间隔**：小于一份会提前停住，大于一份 `k` 恒 0（整段卡住等快照）。
  位置：`js/sim/constants.js` `NET_PETAL_LAG`。

## 网络 / 权威

- **`requestSync` 只在单机成立**：联机恒 `undefined`，调用点必须自己写第二条路径，
  一漏就是功能静默失效（`/give`、`/w` 就这么坏的）。→ 一律改"本地预测 + 回执覆盖"。
- **服务端断线不能立刻销毁会话**：否则"掉线没太久还能接回"永远不成立。
  用 `detachSession` + `DETACH_GRACE_TICKS`，客户端 `join` 带 `resume`。
  位置：`js/net/server.js` `detachSession/reattachSession/purgeDetached`。
- **挂载态实体不消耗寿命**：蒲公英绒球挂在母体上时若走常规弹体 tick，5 秒后会自己消失。
  用 `flight === false` 早退。位置：`js/net/server.js` `_tickHornetProjectiles`。
- **快照对象只在一步内有效**：池化对象出池后不得留到下一帧。`LocalNet` 同步消费、
  `WebSocketNet` 发送前序列化。

## 单机 / 联机

- **单机的权威不能由客户端帧驱动**：切后台 → 客户端不跑帧 → 世界暂停（联机不会）。
  → `LoopbackTransport` 自己持调度器。
- **`window.__debug` 在 Node 服务端恒为 false**：`_invDebug()` 读的是沙箱里的 `window`，
  所以"客户端调试无限库存"在联机下不成立，合成会真的 `not enough`。
  位置：`js/net/server.js` `_invDebug`。
- **两份脚本清单**：`index.html` 与 `server.js` 的 `WORLD_SCRIPTS` 必须同时改，
  漏一处是运行时 `ReferenceError`（`DETACH_GRACE`、`en_US.js` 都踩过）。

## 渲染 / UI

- **`canvas.width` 不能用 `parseFloat(cv.style.width)`**：宽高来自 CSS 时 inline style 是空的，
  `NaN` 会让整块画布不绘制（表现为"血条不跟随/不显示"）。用常量或 `getBoundingClientRect`。
  位置：`js/ui.js` `mountPlayerHud`。
- **容器 `pointer-events:none` 时收不到自己的 mousemove**：悬浮判定要挂在 `document` 上按矩形算。
  位置：`js/ui.js` `mountPlayerHud`。
- **禁止一切渐变**：见 `AGENTS.md` 美术硬规则。
- **花瓣位置分两种坐标系**：绕轨花瓣用"相对玩家偏移"，滞留实体（Pollen/Honey/Web）必须用
  **绝对坐标**，否则会被玩家拖着走。位置：`js/sim/player.js` `_netLerp` 的 `rel`。

## 数据 / 素材

- **不预处理素材**：地图读 `.tmj`、语言包读 `.txt`；产物与原文件不一致时修读取路径。
- **i18n 变量名是 `window.I18N_ZH_CN`**（不是 `I18N_ZH`），`lang.js` 按这个名字注册。

## 战斗 / 实体

- **实体删除只能走 `EntityFX.despawn`**：`splice/pop/filter/length=0` 会跳过退场计时，
  实体停在最后一帧（"看不见但还在判定"）。
- **花瓣"复活"必须走 `petalExit.reclaim`**：只把 `dead` 置回 false 会留下 `exiting=true`。
- **`dead` 是业务标记，不是表现计时**：表现计时归 `EntityFX`。
