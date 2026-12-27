# florr 官方数据暂存（api-offical-data）

> 目录名按需求原样使用 `api-offical-data`（offical 未改写为 official）。
> 本目录只放参考资料，**不参与游戏运行、不修改 `assets/`**。

抓取时间：2026-12-27（UTC+8）。

## 这里有什么

| 目录 | 来源 | 版本 | 性质 |
| --- | --- | --- | --- |
| `official-8e0296b2/` | 官方 CDN `static.florr.io/<hash>/`（hash 取自 `florr.io` 首页 `versionHash`） | **当前最新 build `8e0296b2…`**（client.wasm Last-Modified 2026-12-26） | 官方原样：14 个 en_US + 14 个 zh_CN i18n 文案（名称/描述/属性文案/更新日志），**不含数值** |
| `catalog-52618cae/` | GitHub `xcx0902/florrio-world`（`data/catalog/catalog.json` + `reference/52618cae/exports/*.jsonl`） | build `52618cae…`（2026-12-07 快照） | 从官方 `client.wasm` 的 `_Util_GetPetals` / `_Util_GetMobs` 导出生成的**完整数值+字段目录**：118 花瓣 / 83 怪物 / 10 稀有度，逐稀有度带 `raw`（官方 tooltip 属性）与 `derived`（派生数值） |
| `diff-current-vs-catalog.json` | 上面两份对比生成 | — | 当前官方 build 相对 catalog 的条目缺口（新增 9 花瓣 + 9 怪物） |
| `manifest.json` | 本目录所有数据文件的清单（字节数 + sha256） | — | 校验用 |

## 当前官方 build 与 catalog 的版本差（重要）

- 官方最新 build：`8e0296b21c92ee7af1e4696aaff4a2f1aa8f86e1`（2026-12-26）
  - `en_US` i18n：127 个花瓣键、92 个怪物键、117 个天赋键
  - 更新日志（`official-8e0296b2/i18n/en_US/changelog.txt`）最新两条：
    - 2026-12-11：50 级起游客被要求绑定账号，75 级起不可跳过
    - 2026-12-10：新增伤害类型（Normal/Poison/Lightning/Blunt/Pierce/Soft）与体质类型（Normal/Armored/Tough/Soft），大量花瓣/怪物围绕新类型重平衡；Tooltip 显示类型与倍率；木桩可在合成菜单配置
- 已提取的数值 catalog：`52618caec8c835bda88ce34c17aa6214ef3f7f84`（2026-12-07 观测）
  - 118 花瓣（id 1..118 连续，无缺口）
  - 83 怪物（id 1..84 去掉调试用 57；其中 73 个有导出数值，10 个仅名称）
  - **不含** 12-10 的伤害/体质类型与重平衡，也**不含**之后新增的 9 个花瓣与 9 个怪物（见 `diff-current-vs-catalog.json`）
- 为什么没有「当前 build 的全量数值」：florr.io 的数值表编译在 24.8MB 的 `client.wasm` 里，没有公开 JSON API；`florrio-world` 的 catalog 是目前唯一公开的、从官方 wasm 原生导出函数提取的完整字段库，但它冻结在 12-07 build。要拿最新数值只能等它适配新 build，或自行对其 wasm 导出函数做同样的独立 Node 提取（见其 `reference/52618cae/exports/provenance.json` 的方法说明）。

## catalog 字段速览（`catalog-52618cae/catalog.json`）

顶层：`schema` / `version` / `clientBuild` / `sources` / `coverage` / `rarities` / `localSimulation` / `petals` / `mobs`

- `rarities[]`：`{ id, key, name }`，共 10 档（common … eternal, unique）
- `petals[]`：`{ id, sid, name, simulation, evidence, rarities[] }`
  - `rarities[r]`：`{ rarity, status, raw, derived }`
  - `raw`：官方 tooltip 原始行 `[属性键, 值…]`（如 `Petal/Attribute/Health`、`Petal/Attribute/Damage`、`reloadTime`、`droppable`、`shoppable`）
  - `derived`：`health` / `damage` / `reloadMs` / `attributes{}` / `body{ health, contact_damage }` 等
- `mobs[]`：`{ id, sid, name, status, role, simulation{ radius… }, evidence, drops[], rarities[] }`
  - `drops[]`：`{ baseChance, type }`（type = 花瓣 id）
  - `rarities[r].raw`：`Mob/Attribute/HealthRange`、`Damage`、`Armor`、`exp` 等；`derived`：`healthMin/Max/health/damage/armor/exp/attributes/body`
- 原始导出文件在 `catalog-52618cae/exports/`：`petals.jsonl`（118 行）、`mobs.jsonl`（73 行）、`talents.jsonl`（96 个天赋等级条目，字段 `id/sid/cost/rarity/deps/tooltip`）
- `analysis/catalog-candidates.json`：客户端文本池里的候选名称表（花瓣/怪物/稀有度/天赋/地图）

## 官方最新文案（`official-8e0296b2/i18n/`）

`en_US` 与 `zh_CN` 各 14 个 `.txt`，与官方 CDN 原样一致：
`achievements / attributes / changelog / chat / commands / drops / format / maps / mobs / petals / rarities / talents / tutorial / ui`

- `petals.txt` / `mobs.txt` / `talents.txt`：`Name` / `FullName` / `Description` 等，含新条目（如 `Petals/pistol`、`Mobs/pistol_shrimp`）
- `attributes.txt`：最新属性键与文案，已包含 12-10 的 `Attribute/DamageWithType/*`、`HealthWithType/*`、`DamageTypeName/*`、`BodyTypeName/*`、`DamageTaken*` 等
- `changelog.txt`：官方更新日志（最新到 2026-12-11）

## 刷新方法

1. 取最新版本哈希：`curl -sL -A "Mozilla/5.0" https://florr.io/ | grep -oE 'versionHash = "[0-9a-f]{40}"'`
2. 下载最新 i18n（en_US / zh_CN 各 14 个文件）到新的 `official-<hash前8位>/i18n/`
3. 数值 catalog：等 `https://github.com/xcx0902/florrio-world` 的 `data/client.json` 指向新 build 后，重新拉：
   - `data/catalog/catalog.json`
   - `reference/<build前8位>/exports/{petals,mobs,talents}.jsonl`
   - `reference/<build前8位>/analysis/catalog-candidates.json`
4. 重新生成本目录的 `diff-current-vs-catalog.json` 与 `manifest.json`

## 已评估但未采用的其他来源

- `sussybite8888/florr_data`（2026-10-06）：`mob_stats.json` 有逐稀有度 HP/伤害/护甲等，但 `petal_table.json` 只有名称/描述/重载，没有花瓣数值；版本更旧。
- `flowrix-io/florr_clone` `data/*.json`：二次创作服务端配置（字段自定义），且不含 12 月新增花瓣/怪物。
- `NautikalTwilight/florr`：README 已声明不再维护。
- `FlorrDev/flower`、`EKEKEEK/FlorrDpsCal`：单页工具/机器人内嵌数据，非官方全量字段库。
