# official-8e0296b2 — 当前官方 build 的文案快照

- 来源：`https://florr.io/` 首页 `versionHash` → `https://static.florr.io/8e0296b21c92ee7af1e4696aaff4a2f1aa8f86e1/`
- 抓取时间：2026-12-27（UTC+8）
- 官方 `client.wasm` Last-Modified：2026-12-26 11:47:28 GMT；`client.js`：2026-12-26 05:46:32 GMT
- 元信息见 `build.json`

## 内容

`i18n/en_US/*.txt` 与 `i18n/zh_CN/*.txt` 各 14 个文件，均为官方 CDN 原样下载：

`achievements` `attributes` `changelog` `chat` `commands` `drops` `format` `maps` `mobs` `petals` `rarities` `talents` `tutorial` `ui`

- 这是**最新官方文本**：127 花瓣键、92 怪物键、117 天赋键，已含 2026-12-10 新增的伤害类型/体质类型属性文案（`attributes.txt`）。
- 数值不在 i18n 里（编译在 `client.wasm`，24,784,840 字节，未存入本目录；需要时按 `build.json` 的 URL 下载）。
