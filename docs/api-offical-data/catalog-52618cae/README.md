# catalog-52618cae — 官方客户端内容目录（数值 + 字段）

- 来源：`https://github.com/xcx0902/florrio-world`（拉取时 main commit `b93a8c37ca455409978d7c7fd8ec94fc5cc21166`）
- 对应官方 build：`52618caec8c835bda88ce34c17aa6214ef3f7f84`（2026-12-07 17:54 观测）
- 生成方式：在该项目里用独立 Node 进程加载**未修改的原版 client.wasm**，调用原生 `_Util_GetPetals` / `_Util_GetMobs` 等导出函数，再由 `tools/catalog/generate.py` 汇总成 `catalog.json`（方法见其 `reference/52618cae/exports/provenance.json`）
- 抓取时间：2026-12-27（UTC+8）

## 文件

| 文件 | 说明 |
| --- | --- |
| `catalog.json` | 完整目录：`rarities` / `petals`(118) / `mobs`(83) / `coverage` / `sources` |
| `exports/petals.jsonl` | 118 行官方导出原始记录（逐稀有度 `tooltip` 属性、`reloadTime`、`droppable`、`shoppable`） |
| `exports/mobs.jsonl` | 73 行官方导出原始记录（逐稀有度 `tooltip` 属性、`exp`、`drops`） |
| `exports/talents.jsonl` | 96 个天赋等级条目：`id / sid / cost / rarity / deps / tooltip` |
| `analysis/catalog-candidates.json` | 客户端文本池候选名表（花瓣/怪物/稀有度/天赋/地图） |

## 注意

- 该目录对应 **2026-12-07 build**，早于官方 2026-12-10 的伤害/体质类型改版与重平衡，也早于之后新增的 9 个花瓣 / 9 个怪物；差异见上级目录 `diff-current-vs-catalog.json`。
- `derived.health` 等派生值按 `healthPolicy`（如 `midpoint-of-displayed-range`）计算；`simulation.radius` 等部分字段是 florrio-world 的本地选值（`localSimulation.note` 有说明），不全是官方数值。
