# florr 官方数据暂存（api-offical-data）

> 目录名按需求原样使用 `api-offical-data`（offical 未改写为 official）。
> 本目录只放参考资料与同步脚本，**不参与游戏运行、不修改 `assets/`**。

## 目录结构

| 目录 / 文件 | 说明 |
| --- | --- |
| **`official/`** | **官方最新源数据 + 提取代码**（定期同步，见下）。含 `sync.mjs` / `extract-wasm.mjs`、`build.json`、`history.json`、`raw/{petals,mobs,talents}.jsonl`、`catalog.json`、`i18n/{en_US,zh_CN}/*.txt` |
| `catalog-52618cae/` | 历史快照：2026-12-07 旧 build `52618cae…` 的数值目录（来自 `xcx0902/florrio-world` 的提取结果），留作对照 |
| `diff-current-vs-catalog.json` | 当前 `official/catalog.json` 相对 2026-12-07 旧快照的条目差异（新增 9 花瓣 + 9 怪物，其中 dummy 仅 i18n） |
| `manifest.json` | 本目录所有数据文件的清单（字节数 + sha256），每次同步自动重建 |

> 之前单独放的 `official-8e0296b2/`（只有 i18n）已并入 `official/`，不再重复保留。

## 当前官方最新 build（`official/build.json`）

- 版本哈希：`8e0296b21c92ee7af1e4696aaff4a2f1aa8f86e1`（来自 `https://florr.io/` 首页 `versionHash`）
- 资源基址：`https://static.florr.io/8e0296b21c92ee7af1e4696aaff4a2f1aa8f86e1/`
- `client.wasm`：24,784,840 字节，sha256 `882535832e4a2665bdccb52f61280db02ed7e2d71c272ce10a762d3af0fa3863`（只缓存到系统临时目录，不进仓库）
- 直接从 wasm 导出得到：
  - 花瓣 **127** 条（id 1..127，含 12 月新增的 `fossil` `crystal` `thorn` `conch` `ink` `anchor` `tentacle` `pistol` `cannon`）
  - 怪物 **81** 条（id 1..92，缺 `13,15,17,35,57,60,62,64,66,69,84`；其中 `57` 是调试木桩）
  - 天赋等级条目 **96** 条
  - 官方 tooltip 已带 2026-12-10 新增的伤害类型/体质类型标注（如 `["Petal/Attribute/Health",30,"armored"]`、`["Mob/Attribute/Damage",10,"normal"]`）
- 官方 i18n（en_US / zh_CN 各 14 个文件）：127 花瓣键 / 92 怪物键 / 117 天赋键

## 同步（定期）

```sh
node docs/api-offical-data/official/sync.mjs
```

- 脚本先抓 `florr.io` 首页哈希：与 `official/build.json` 相同且文件齐全 → 直接退出；不同 → 重新下载 i18n、临时下载 `client.js`/`client.wasm`、提取并覆盖 `official/` 下的数据文件。
- 原理与字段说明见 `official/README.md`。

## 历史

- 2026-12-27：首次建立 `official/` 并成功从当前官方 `client.wasm` 导出（此前只有 12-07 的第三方提取快照 `catalog-52618cae`，缺 12-10 改版与新条目）。
