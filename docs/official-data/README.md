# 官方数值表（florr.io，供对照/导入）

来源：[xcx0902/florrio-world](https://github.com/xcx0902/florrio-world) 的 `data/catalog/balance.json`
（该仓库标注为 *Official florr.io's Current Version*，由官方客户端导出）。
导出时的客户端构建：`clientBuild = 52618caec8c835bda88ce34c17aa6214ef3f7f84`。

整理脚本：`dev/_export_official.js`（把 `balance.json` 拆成下面几张易读表；`dev/_test/florr/data/` 是下载缓存，已 gitignore）。

## 文件

| 文件 | 内容 |
|---|---|
| `petals.json` | **118** 张花瓣 × 10 档：`health` / `damage` / `armor`（有则写），外加 `radius`、`reloadMs`、`droppable`、`shoppable` |
| `mobs.json` | **83** 只生物 × 10 档：`health` / `damage` / `armor` / `exp`，外加 `role`、`radius`、`drops[{baseChance,type}]` |
| `rarities.json` | 10 档稀有度顺序 + 生物血量倍率表 `health_scale` |
| `balance.json` | 原始全量（含 `tooltip` 原文、`evidence` 出处、`sha256`、`coverage`），1418KB |
| `behaviors-petals.json` / `behaviors-mobs.json` | 每张花瓣/每只生物的行为说明（文字，来自 `data/behaviors/raw/*.json`） |

## 口径（重要）

- 稀有度 **10 档**：`common, unusual, rare, epic, legendary, mythic, ultra, super, eternal, unique`；
  **`unique` 排在最后**，官方口径里 `unique` 与 `eternal` 数值相同。
- **花瓣**：每档 **×3**（common 1 → unusual 3 → … → ultra 729 → super 2187 → eternal/unique 6561）。
  例：`bone` common `health 10 / armor 10 / damage 14` → legendary `810 / 810 / 1134` → ultra `7290 / 7290 / 10206`。
  例外（不是 ×3，官方逐档写死）：`light`（rare/common = 4.5）、`stinger`、`pollen`、`beetle_egg`、`fang`、`ant_egg`、
  `blood_stinger`、`magic_stinger`、`coral` 等（health 逐档不变或倍率不同）。
- **生物**：用 `rarities.json` 的 `health_scale`（1 → 3.75 → 13.5 → 54 → 324 → 3159 → 196830 → 4374000 → 26244000）。
  例：`ladybug` common `health 60 / damage 10 / armor 1 / exp 1`。
- 花瓣的 `reloadMs` 是**未加天赋**的基础值（official：basic 2500ms、bone 2500ms、leaf 1800ms…）；
  UI 上显示的更短是因为 Reload 天赋。
- 缺 10 只生物的导出（`coverage.mobs.gapIds`: 13, 15, 17, 35, 60, 62, 64, 66, 69, 84），`dummy` 被排除（调试用假人）。

## 与本仓库的差异（2026-12 记录）

用 `dev/_balance_cmp.js` 对照 `assets/data/registry.js` / `js/data.js`：

- 我们已做的 27 张花瓣里 **15 张** common 档与官方不一致；49 只已做生物里 **40 只**不一致。
- 官方给花瓣也有 `armor`（bone 10/30/90…），我们目前**没有花瓣护甲**这一套（引擎读 `petalStatsFor` 时没有 armor 字段）。
- 生物高稀有度差距最大（例：ladybug `ultra` 官方 11809800，我们 8748000）。
