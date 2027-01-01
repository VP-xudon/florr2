# official — florr.io 官方最新源数据（含提取代码）

这个子文件夹负责**官方最新 build 的源数据**：每次同步会按 `florr.io` 首页的 `versionHash` 拉取对应 `static.florr.io/<hash>/` 资源，并用本目录的脚本直接从官方 `client.wasm` 导出数值。

当前记录版本：见 `build.json` 的 `versionHash`；同步历史见 `history.json`。

## 一键同步

```sh
node docs/api-offical-data/official/sync.mjs            # 只在新 build 时同步（没变直接退出）
node docs/api-offical-data/official/sync.mjs --force    # 强制重下 + 重提取
node docs/api-offical-data/official/sync.mjs --verbose  # 打印 wasm 导入调用等调试信息
node docs/api-offical-data/official/sync.mjs --hash <40位hex>
node docs/api-offical-data/official/sync.mjs --wasm <本地 client.wasm> --js <本地 client.js>
```

- 只依赖 Node 22+（内置 `fetch` / `WebAssembly` / `node:crypto`），没有 npm 依赖。
- `client.js` / `client.wasm` 只下到系统临时目录（`os.tmpdir()/florr2-official-cache/<hash>/`），不进仓库。
- 抓 `florr.io` 首页时如果 Node `fetch` 被 Cloudflare 403，会自动退回调用系统 `curl`（带浏览器 UA/Accept 头）。
- 拉取失败 / wasm 提取失败会直接报错退出，不会写入半成品。

## 提取原理（`extract-wasm.mjs`）

1. 从 `client.js` 源码里按 `._Util_GetPetals=e.$a` 这类绑定，反查当前 build 的真实 wasm 导出名（混淆名每个 build 都变，不写死）。
2. 解析 wasm 导入段拿到 96 个导入函数的签名，用最小桩导入（返回 0 / `0n`）实例化**未修改的原版 `client.wasm`**——不跑浏览器、不启动游戏、不联网。
3. 调用构造函数入口（当前是 `Ra`），再调用：
   - `_Util_GetPetals()` → 127 行 JSONL：`{ id, sid, rarities[], ... }`
   - `_Util_GetMobs()` → 81 行 JSONL：`{ id, sid, drops[], rarities[] }`
   - `_Util_GetTalents()` → 96 行 JSONL：`{ id, sid, cost, rarity, deps?, tooltip? }`
   - `_Util_GetAssemblerMatrix()` → `"nah dawg"`（官方彩蛋字符串）
4. 每个导出都跑两遍，要求逐字节一致，否则中止。
5. 返回值是指向 wasm 内存里 NUL 结尾 UTF-8 字符串的指针，脚本直接按指针读取。

## 目录内容

| 文件 | 说明 |
| --- | --- |
| `sync.mjs` | 同步入口：抓哈希 → 下 i18n / wasm / js → 提取 → 生成 catalog / build / history / manifest |
| `extract-wasm.mjs` | wasm 导出核心（可单独 import 使用） |
| `build.json` | 当前同步到的官方 build：哈希、base URL、抓取时间、wasm/js 字节数与 sha256、导出名、导入调用统计、条目数 |
| `history.json` | 历次同步过的 build 列表（首次/最近同步时间、条目数） |
| `raw/petals.jsonl` | 官方原始导出（花瓣）：127 行，`id / sid / rarities[]`，每档稀有度含 `tooltip` 原始行（**第 3 个元素起是伤害类型/体质类型**）、`reloadTime`、`droppable`、`shoppable` 等 |
| `raw/mobs.jsonl` | 官方原始导出（怪物）：81 行，含 `drops[]`、`rarities[]`（`tooltip` + `exp`） |
| `raw/talents.jsonl` | 官方原始导出（天赋等级条目）：96 行，`cost / rarity / deps / tooltip` |
| `raw/assembler.json` | `_Util_GetAssemblerMatrix()` 的返回值 |
| `catalog.json` | 汇总目录：`rarities` / `petals` / `mobs` / `talents` / `coverage`，在 raw 之上补了 `name`/`description`（来自 i18n）和 `derived` 便利字段 |
| `i18n/en_US/*.txt`、`i18n/zh_CN/*.txt` | 官方当前 build 的 14 个文案文件（名称/描述/属性文案/changelog 等） |

## `catalog.json` 字段

- `schema: "florr2.official-catalog/1"`、`version` / `clientBuild` = 官方 40 位哈希、`fetchedAt`
- `rarities[]`：`{ id, key, name }`，固定 10 档：common / unusual / rare / epic / legendary / mythic / ultra / super / eternal / unique
- `petals[]`：`{ id, sid, name, description, rarities[], ...官方其余顶层字段（premiumPrice / magicVersion / isStackable / isPassive / magicPetal） }`
  - `rarities[r]`：`{ rarity, rarityKey, status: "exported", raw, derived }`
  - `raw`：官方导出的该稀有度对象原样（`tooltip` 原始行、`reloadTime`、`droppable`、`shoppable` …）
  - `derived`：`health`、`damage`、`reloadMs`（未单独给时继承首个有 `reloadTime` 的稀有度）、`attributes`（短键名 → 值，如 `health` / `damage` / `mob_health` / `interval`）、`types`（带类型标注的属性 → 类型）、`body{ health, contact_damage, body_type, damage_type }`
- `mobs[]`：`{ id, sid, name, description, drops[], rarities[] }`
  - `drops[]`：`{ baseChance, count, type, typeSid }`（`type` 是花瓣数值 id，`typeSid` 已解析成花瓣 key）
  - `rarities[r].raw`：官方导出原样（`tooltip`、`exp` 等）
  - `derived`：`healthMin / healthMax / health / healthPolicy / damage / damageType / armor / exp / attributes / body`
    - `HealthRange` 的 `health` 取显示区间中点，`healthPolicy: "midpoint-of-displayed-range"`
    - `Health` 固定值直接取 `health`，`healthPolicy: null`
    - `body_type` 取自 Health/HealthRange 行附带的类型字符串；`damage_type` 取自 Damage 行附带的类型字符串
- `talents[]`：原始 96 个等级条目
- `coverage`：
  - `petals`: 导出 127，id 1..127，i18n 127 键，完全对齐
  - `mobs`: 导出 81，id 1..92 缺 `13,15,17,35,57,60,62,64,66,69,84`（共 11 个；其中 `57` 是调试木桩，其余是部件/NPC/仅名称条目）；`nameOnlyI18n` 列出只有 i18n 名称、没有数值导出的 11 个 key
  - `talents`: 导出 96 个等级条目，i18n 117 键（96 个等级键 + 21 个基础名键）

## 局限

- 只有官方 `_Util_*` 导出函数给得出的数据；图标、模拟半径、AI 行为参数、地图生成表等不在这些导出里。
- `name` / `description` 来自 i18n（`en_US`），保留官方原始标记文本（`<c val=...>` 等）。
- `derived` 是脚本按 tooltip 行派生的便利字段，权威值仍以 `raw.tooltip` 为准。
- `healthPolicy` 中点只是“显示区间”的中点，不等于游戏内实际随机血量（实际值在区间内随机）。
- 同步只覆盖 `official/` 下这些文件；不碰仓库其它目录（尤其 `assets/`）。
