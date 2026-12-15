# 工具区 token 基线（#164）

> 状态：现行（门禁基线，tool-token-baseline.test.ts 依赖本表数值；工具增删后重跑 --write 并随 PR 提交）

> 口径：tokens = ceil(chars/4)（近似值，门禁只依赖同口径相对变化）。
> catalog 层 = buildToolCatalog 真实提示文本；schema 层 = function calling tools 数组结构化 JSON。
> all-hosted = SSH/云存储/音乐三组托管工具强制可见（等价实机全配置）。MCP 组合待 MCP mock 基建后补。

> 基线表由 `npx tsx scripts/tool-token-baseline.ts --write` 生成；门禁阈值见 tool-token-baseline.test.ts（超限 = 基线 × 1.05）。

| mode | 组合 | 工具数 | catalog tokens | schema tokens | 合计 |
| --- | --- | ---: | ---: | ---: | ---: |
| chat | default | 9 | 284 | 734 | 1018 |
| code | default | 15 | 429 | 1760 | 2189 |
| work | default | 17 | 467 | 1918 | 2385 |
| chat | all-hosted | 13 | 365 | 1094 | 1459 |
| code | all-hosted | 26 | 650 | 2799 | 3449 |
| work | all-hosted | 32 | 769 | 3317 | 4086 |
