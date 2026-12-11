# git-inspector

为 `AI Agent Harness-knomi` 提供只读 Git 仓库洞察能力的插件。

## 为什么需要它

`knomi` 内置的 `Workspace` 出于安全边界默认忽略 `.git` 目录，因此主程序本身无法读取分支状态、差异和提交历史。安装 `git-inspector` 后，宿主通过标准 `knomi.plugin/v1` 协议动态获得 Git 感知能力，无需改动主程序源码。

## 暴露能力

- **权限声明**：`workspace:read`、`exec:git`
- **Agent 工具**：
  - `plugin__git_inspector__git_status`：查看分支、暂存区、未暂存改动与未跟踪文件
  - `plugin__git_inspector__git_diff`：查看工作区、暂存区或分支范围差异
  - `plugin__git_inspector__git_log`：按条数、作者或路径查询最近提交
  - `plugin__git_inspector__git_blame_range`：查看指定文件行号范围的提交归属
- **快捷命令**：
  - `change-brief`：生成当前分支状态、Diff 统计与最近提交的 Markdown 摘要
- **提示词贡献**：检测到当前工作区为 Git 仓库时，自动向模型告知当前分支和基准分支

## 配置项

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxCommits` | integer (1–100) | `20` | `git_log` 和 `change-brief` 最多返回的提交数 |
| `maxDiffChars` | integer (1000–64000) | `12000` | `git_diff` 返回文本截断上限 |
| `includeUntracked` | boolean | `true` | 是否包含未跟踪文件 |
| `defaultBaseBranch` | string | `"main"` | 对比分支范围时的默认基准分支 |

## 快速体验

```sh
npm run cli -- plugin install ./plugins/git-inspector
npm run cli -- plugin config set git-inspector maxCommits 10
npm run cli -- plugin run git-inspector change-brief --workspace .
```
