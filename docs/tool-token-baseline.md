# 工具区 token 基线（#164）

> 状态：现行（门禁基线，tool-token-baseline.test.ts 依赖本表数值；工具增删后重跑 --write 并随 PR 提交）

> 口径：tokens = ceil(chars/4)（近似值，门禁只依赖同口径相对变化）。
> 工具集合 = 生产 `registerAllTools` 全量注册 + `resolveRunCapabilities` 真实能力装配（默认设置：`chatToolsEnabled=false`、`toolModeOverrides={}`、search 后端 `off`）；chat 仅 `chatBuiltin` 工具，code/work 带模式过滤与 search backend 过滤。
> catalog 层 = `buildToolCatalog(capabilities.tools)` 提示文本（仅 registry 工具；harness 内置工具不进目录提示文本）。
> schema 层 = 实际发给模型的完整 function calling tools 数组（registry 工具 + harness 内置工具），与 `cyrene-harness` 共用 `buildHarnessToolSpecs` 单源构造；内置工具按桌面默认假设计入：chat=update_todo/ask_user/confirm_uncertain_effect/read_tool_result + plan NORMAL 三件；code 另有 task/close_task + plan NORMAL 三件；work 另有 task/close_task（无 plan 工具）。
> 工具数 = 完整 tools 数组长度（registry + harness 内置）。
> all-hosted = SSH/云存储/音乐三组托管工具强制可见（等价实机全配置）；chat 默认只暴露 `chatBuiltin`，因此 chat 行在 all-hosted 下不变。MCP 组合待 MCP mock 基建后补。

> 基线表由 `npx tsx scripts/tool-token-baseline.ts --write` 在起止标记间生成；门禁阈值见 tool-token-baseline.test.ts（catalog/schema ≤ 基线 × 1.05，toolCount 精确相等）。

<!-- tool-token-baseline:start -->
| mode | 组合 | 工具数 | catalog tokens | schema tokens | 合计 |
| --- | --- | ---: | ---: | ---: | ---: |
| chat | default | 10 | 39 | 1353 | 1392 |
| code | default | 47 | 893 | 7317 | 8210 |
| work | default | 45 | 891 | 8030 | 8921 |
| chat | all-hosted | 10 | 39 | 1353 | 1392 |
| code | all-hosted | 56 | 1076 | 9350 | 10426 |
| work | all-hosted | 58 | 1155 | 10758 | 11913 |
<!-- tool-token-baseline:end -->
