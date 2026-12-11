# code-guard

为 `AI Agent Harness-knomi` 提供写入前安全护栏、工作区规范扫描与审批落盘审计报告的插件。

## 与 `git-inspector` 的核心区别

`git-inspector` 侧重调用外部只读命令补充信息；`code-guard` 不执行任何外部子命令，所有文件读取与笔记写入均通过宿主反向 JSON-RPC（`host/workspace.*`、`host/library.writeNote`）完成，并注册了 `beforeToolCall` 与 `afterToolCall` 生命周期钩子，可以直接拦截存在风险的模型工具调用。

## 暴露能力

- **权限声明**：`workspace:read`、`library:write`、`hooks:beforeToolCall`、`hooks:afterToolCall`
- **生命周期钩子**：
  - `beforeToolCall`：在 `write_file` 执行前检查待写入内容，命中疑似密钥（AWS Key、`sk-...`、GitHub Token、PEM 私钥等）或自定义 `forbiddenPatterns` 正则时阻断写入，并将原因返回给模型
  - `afterToolCall`：在 `write_file` 成功后附加测试核验提示
- **Agent 工具**：
  - `plugin__code_guard__scan_workspace`：通过宿主安全文件接口扫描工作区中的风险规则、TODO/FIXME 债与超大文件
  - `plugin__code_guard__check_snippet`：在写入前预检任意代码片段
- **快捷命令**：
  - `audit-report`：生成完整 Markdown 审计报告；若配置 `autoSaveReportToLibrary=true` 或传参 `{"saveToLibrary": true}`，将通过宿主原生 Diff 审批流提议保存至 `files/code-guard-report.md`

## 配置项

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `blockSecretWrites` | boolean | `true` | 是否阻断包含疑似密钥的 `write_file` |
| `forbiddenPatterns` | string[] | `["eval\\(", "TODO\\(urgent\\)"]` | 自定义禁用正则列表 |
| `scanExtensions` | string | `".ts,.tsx,.js,.mjs,.py,.json,.md"` | 工作区扫描扩展名白名单 |
| `maxFileSizeWarning` | integer (1000–65536) | `20000` | 单文件体积告警阈值（字节） |
| `autoSaveReportToLibrary` | boolean | `false` | 运行 `audit-report` 后是否自动提议保存至项目笔记 |

## 快速体验

```sh
npm run cli -- plugin install ./plugins/code-guard
npm run cli -- plugin run code-guard audit-report --workspace .
npm run cli -- plugin test-hook beforeToolCall --workspace . --payload '{"tool":"write_file","args":{"path":"demo.ts","content":"eval(\"1+1\")"}}'
```
