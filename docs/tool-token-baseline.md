# 工具区 token 基线（#164）

> 状态：现行（门禁基线，tool-token-baseline.test.ts 依赖本表数值；工具增删后重跑 --write 并随 PR 提交）

> 口径：tokens = ceil(chars/4)（近似值，门禁只依赖同口径相对变化）。
> 工具集合 = 生产 `registerAllTools` 全量注册 + `resolveRunCapabilities` 真实能力装配（默认设置：`chatToolsEnabled=false`、`toolModeOverrides={}`、search 后端 `off`）；chat 仅 `chatBuiltin` 工具，code/work 带模式过滤与 search backend 过滤。
> catalog 层 = `buildToolCatalog(capabilities.tools)` 提示文本；schema 层 = function calling tools 数组结构化 JSON（与 `cyrene-harness.ts` 的 `ToolSpec` 同构：`name=id`，`parameters.inputSchema.properties/required`）。
> all-hosted = SSH/云存储/音乐三组托管工具强制可见（等价实机全配置）；chat 默认只暴露 `chatBuiltin`，因此 chat 行在 all-hosted 下不变。MCP 组合待 MCP mock 基建后补。

> 基线表由 `npx tsx scripts/tool-token-baseline.ts --write` 生成；门禁阈值见 tool-token-baseline.test.ts（超限 = 基线 × 1.05）。

| mode | 组合 | 工具数 | catalog tokens | schema tokens | 合计 |
| --- | --- | ---: | ---: | ---: | ---: |
| chat | default | 3 | 39 | 341 | 380 |
| code | default | 36 | 855 | 5456 | 6311 |
| work | default | 37 | 853 | 6444 | 7297 |
| chat | all-hosted | 3 | 39 | 341 | 380 |
| code | all-hosted | 47 | 1076 | 7873 | 8949 |
| work | all-hosted | 52 | 1155 | 9556 | 10711 |
