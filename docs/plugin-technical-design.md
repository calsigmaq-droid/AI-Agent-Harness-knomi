# AI Agent Harness-knomi 插件系统技术方案

## 1. 仓库隔离与分支策略

原始仓库 `calsigmaq-droid/knomi` 保持只读，不产生任何提交或推送。GitHub 同账号下无法直接对自有仓库执行 `fork`，且仓库名不允许包含空格，因此按以下方式建立独立开发仓库：

1. 在账号 `calsigmaq-droid` 下创建新仓库 `AI-Agent-Harness-knomi`（默认私有，确认后可设为公开）。
2. 从 `https://github.com/calsigmaq-droid/knomi.git` 克隆完整提交历史，将 `origin` 指向新仓库，并把 `upstream` 的 push URL 设为 `DISABLED`，从机制上防止误推原始仓库。
3. 将原始 `main` 分支原样推送到新仓库作为基线，再从 `main` 切出 `feat/plugin-harness` 分支进行全部插件能力开发，测试通过后可按需合并到新仓库的 `main`。

## 2. 宿主现状与改造切入点

当前 `knomi` 是一个基于 Electron + React + TypeScript（Node.js 22+、`node:sqlite`）的本地桌面 coding agent，核心链路集中在以下模块：

| 现有模块 | 当前职责 | 插件接入方式 |
| --- | --- | --- |
| `src/desktop.ts` | 主进程业务编排、状态快照与命令分发 | 持有 `PluginManager` 实例，处理插件安装、启停、配置、运行命令 |
| `src/agent.ts` | Agent 回合循环、工具分发、demo 模式 | 接入插件工具、系统提示词片段、`beforeTurn` / `beforeToolCall` / `afterToolCall` / `afterTurn` 钩子，以及 demo 模式下的 `/plugin` 指令 |
| `src/offered-tools.ts` | 向模型声明可用工具列表 | 合并当前已启用插件暴露的工具定义，并做命名空间防冲突校验 |
| `src/bridge.ts` / `src/preload.cts` / `src/main.ts` | IPC 类型定义、原生目录选择对话框 | 扩展 `Snapshot`、`Command` 和插件目录选择器 |
| `src/ui/app.tsx` / `src/ui/manage.tsx` | 侧栏导航、Skills 与定时任务管理页 | 新增侧栏「插件」入口与独立插件管理、配置、调试运行页 `src/ui/plugins.tsx` |
| 无独立 CLI | 目前仅通过 `electron .` 启动图形界面 | 新增共享同一套核心逻辑的本地 CLI（`src/cli.ts`），形成「桌面应用 + CLI」组合形态 |

现有 `Skills` 是纯静态 Markdown 提示词注入，无法新增工具、无法访问宿主外能力、也无法拦截执行过程。新插件系统与现有 `Skills` 正交并存，不影响原有会话、图谱、记忆与归档格式，且保持原有 `npm test` 全部测试通过。

## 3. 插件协议设计（`knomi.plugin/v1`）

### 3.1 运行模型与进程隔离

插件不采用宿主进程内直接 `import()` 的方式，而采用**子进程隔离 + stdio JSON-RPC 2.0（NDJSON）**协议：

- **故障隔离**：插件异常、死循环或崩溃不会拖垮 Electron 主进程或损坏 SQLite 数据库。
- **语言无关**：主仓库提供零依赖 Node.js ESM SDK（`src/plugin-sdk.ts`），但任何能读写标准输入输出的语言（Python、Go、Rust、Shell 等）都可以按同一协议编写插件。
- **权限受控**：插件通过反向 JSON-RPC 调用宿主能力（读工作区文件、写项目笔记、发起人工 Diff 审批），宿主按清单声明的权限逐项校验。

### 3.2 插件清单格式（`knomi-plugin.json`）

每个插件是一个本地目录，根目录必须包含 `knomi-plugin.json`：

```json
{
  "protocolVersion": "1.0",
  "id": "git-inspector",
  "name": "Git 仓库洞察",
  "version": "1.0.0",
  "description": "查看当前工作区的 Git 状态、差异、提交历史与逐行归属。",
  "author": "knomi-examples",
  "entry": "index.mjs",
  "runtime": {
    "command": "node",
    "args": ["index.mjs"]
  },
  "permissions": [
    "workspace:read",
    "exec:git"
  ],
  "capabilities": {
    "tools": true,
    "commands": true,
    "hooks": [],
    "promptContributor": true
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "maxCommits": {
        "type": "integer",
        "title": "默认提交查询条数",
        "default": 20,
        "minimum": 1,
        "maximum": 100
      },
      "defaultBaseBranch": {
        "type": "string",
        "title": "默认对比基准分支",
        "default": "main"
      }
    }
  }
}
```

清单校验规则：

- `id` 仅允许 `^[a-z0-9][a-z0-9-]{1,47}$`，防止路径穿越与命名冲突。
- `entry` 必须是插件目录内的相对路径，不允许 `..` 或指向目录外的软链接。
- `permissions` 仅支持宿主白名单枚举：`workspace:read`、`workspace:write`、`library:read`、`library:write`、`exec:git`、`hooks:beforeToolCall`、`hooks:afterToolCall`、`hooks:turn`。未声明的权限在运行期直接拒绝。
- `configSchema` 支持 `string`、`integer`、`number`、`boolean`、`array(string)`、`enum` 以及 `secret: true`（敏感字段在界面中掩码显示，磁盘落盘权限 `0o600`）。

### 3.3 JSON-RPC 2.0 通信协议

宿主与插件进程间使用按行分隔的 JSON-RPC 2.0 消息（每行一条 UTF-8 JSON，单条上限 1 MiB）：

| 方向 | 方法名 | 作用 |
| --- | --- | --- |
| Host → Plugin | `plugin/initialize` | 传递宿主版本、插件配置、界面语言、当前工作区元信息 |
| Host → Plugin | `plugin/describe` | 获取插件动态声明的 `tools`、`commands`、`promptFragment` |
| Host → Plugin | `plugin/invokeTool` | 在 Agent 回合或手动测试中调用插件工具，携带 `name`、`arguments`、`callId` |
| Host → Plugin | `plugin/runCommand` | 执行插件暴露的用户级快捷命令，返回结构化文本或 Markdown 报告 |
| Host → Plugin | `plugin/hook` | 触发 `beforeTurn`、`beforeToolCall`、`afterToolCall`、`afterTurn` 钩子 |
| Host → Plugin | `plugin/shutdown` | 通知插件优雅退出，超时则 SIGTERM / SIGKILL |
| Plugin → Host | `host/workspace.list` | 列出工作区目录（受 `workspace:read` 及 `Workspace` 路径安全边界约束） |
| Plugin → Host | `host/workspace.read` | 读取工作区 UTF-8 文本文件（受 `workspace:read` 约束） |
| Plugin → Host | `host/workspace.write` | 请求写入工作区文件（受 `workspace:write` 约束，并复用 knomi 原生 Diff 审批弹窗） |
| Plugin → Host | `host/library.readGraph` | 读取当前项目知识图谱（受 `library:read` 约束） |
| Plugin → Host | `host/library.writeNote` | 向项目附加资料 `files/` 写入 Markdown 笔记（受 `library:write` 约束，走原生审批） |
| Plugin → Host | `host/log` | 上报结构化调试日志，写入插件运行日志供查看 |

工具命名防冲突规则：

- 插件声明工具名如 `git_status` 或 `scan_workspace`，宿主统一对外注册为 `plugin__<pluginId>__<toolName>`（将短横线转为下划线，符合 OpenAI Function Calling 的 `^[a-zA-Z0-9_-]{1,64}$` 规范），在调用回传时剥离前缀交给对应插件，彻底杜绝与内置工具或其他插件重名。

超时与取消机制：

- 单个插件工具调用默认超时 30 秒，生命周期钩子默认超时 5 秒。
- 用户在界面点击「停止生成」触发 `AbortSignal` 时，宿主立即向插件发送取消通知并在宽限期后回收进程，避免僵尸进程滞留。

## 4. 数据存储与插件生命周期

所有插件数据保存在 `KNOMI_HOME/plugins/`，与桌面端和 CLI 共享同一份状态：

```text
$KNOMI_HOME/plugins/
  registry.json          # 已安装插件索引（id、source、mode: copy|link、enabled、installedAt）
  configs/
    <plugin-id>.json     # 各插件配置值（0o600 权限，原子临时文件 rename 写入）
  installed/
    <plugin-id>/         # copy 模式安装后的插件目录副本
```

完整生命周期流程：

1. **安装（Install）**：接受本地插件目录路径。校验 `knomi-plugin.json`、入口文件存在性与路径边界后，默认以 `copy` 模式复制到 `installed/<id>/`（CLI 额外支持 `--link` 开发模式直接指向本地源码目录），写入 `registry.json` 并默认设为已停用或按参数启用。
2. **查看（Inspect）**：汇总静态清单、当前启用状态、配置项与当前值（`secret` 字段脱敏）、动态发现的 Tools / Commands / Hooks 列表、安装来源以及最近一次健康检查结果或错误信息。
3. **配置（Configure）**：按 `configSchema` 校验类型、范围、枚举和必填项后落盘；若插件正在运行，立即热重启或重新 `plugin/initialize` 使新配置生效。
4. **启用 / 停用（Enable / Disable）**：启用时拉起进程并完成 `initialize` + `describe` 握手；停用时发送 `shutdown` 回收进程，其工具、提示词和钩子即刻从下一轮对话中移除。
5. **运行（Run）**：
   - **Agent 自动运行**：连接远程模型时，已启用插件的工具自动出现在模型工具列表中，提示词片段自动进入 system prompt，钩子自动包裹每轮工具调用。
   - **手动直接运行**：用户在桌面「插件」页点击「运行命令」、在聊天框输入 `/plugin <id> <command> [json]`（含本地演示模式），或通过 CLI 执行 `knomi plugin run`，无需远程 API Key 即可验证并运行插件。
6. **卸载（Uninstall）**：停止进程，删除 `registry.json` 记录、配置及 `installed/<id>/`（`link` 模式仅移除索引，不删用户源码目录）。

## 5. 两个具有实质区别的示例插件

两个插件均存放在仓库顶层 `plugins/` 目录中，不写入 `src/` 核心逻辑，完全通过上述 `knomi.plugin/v1` 协议安装、配置和运行。

| 对比维度 | 插件 A：`git-inspector`（Git 仓库洞察） | 插件 B：`code-guard`（代码安全护栏与规范审计） |
| --- | --- | --- |
| 扩展能力类型 | 为宿主补齐**外部版本控制只读感知能力**（knomi 内置 `Workspace` 显式屏蔽 `.git`，宿主本身无法感知 Git 状态） | 为宿主增加**主动策略拦截（Guardrail）与审计报告产出能力** |
| 使用的协议扩展点 | `tools` + `commands` + `promptContributor` | `hooks`（`beforeToolCall` 阻断、`afterToolCall` 审计提示）+ `tools` + `commands` + 宿主写审批回调 |
| 宿主交互模式 | 在受限参数白名单内执行只读 `git` 子命令 | 不启动外部命令，全部通过 `host/workspace.*` 与 `host/library.writeNote` 反向 RPC 完成 |
| 核心配置项 | `maxCommits`、`maxDiffChars`、`includeUntracked`、`defaultBaseBranch` | `blockSecretWrites`、`forbiddenPatterns`、`scanExtensions`、`autoSaveReportToLibrary` |
| 暴露给模型的工具 | `git_status`、`git_diff`、`git_log`、`git_blame_range` | `scan_workspace`、`check_snippet` |
| 可直接运行的命令 | `change-brief`（生成当前分支改动与提交摘要） | `audit-report`（全量扫描风险与规范问题，可按配置经审批写入 `files/code-guard-report.md`） |

两个插件共同验证了宿主协议的四个关键能力：扩展工具集、注入上下文提示词、拦截并阻断危险工具写入、通过宿主审批流安全落盘产物。

## 6. 产品交互：桌面端与 CLI 协同

### 6.1 桌面端界面（Electron + React）

在侧栏 `Skills` 与 `定时任务` 之间新增 **「插件」** 导航页（`src/ui/plugins.tsx`）：

- **顶部操作栏**：提供「安装本地插件」（选择目录）、「加载仓库示例插件」（快捷选择 `plugins/` 下的插件目录，仍走同一安装校验流程）和「刷新状态」。
- **插件卡片列表**：展示名称、版本、ID、状态标签（已启用 / 已停用 / 加载失败）、能力徽标（Tools / Commands / Hooks）和权限声明；卡片底部提供启停开关、查看详情、配置、运行与卸载按钮。
- **动态配置弹窗**：根据 `configSchema` 自动渲染文本框、数字框、开关、下拉菜单和多行列表，保存时显示校验提示。
- **手动运行弹窗**：选择该插件的命令或工具，填入参数并在当前工作区立即运行，弹窗内以 Markdown / 代码块呈现返回结果。
- **对话联动**：输入框工具栏展示当前已启用插件数量与工具数（点击可跳转插件页）；聊天框支持 `/plugin <id> <command> [json]` 在本地演示模式下直接运行插件命令；插件触发 `host/workspace.write` 或 `host/library.writeNote` 时复用 knomi 原生 Diff 审批弹窗。

### 6.2 本地 CLI（`src/cli.ts`）

在 `package.json` 中注册 `"bin": { "knomi": "dist/cli.js" }` 和脚本 `"cli": "node dist/cli.js"`，提供完整终端管理与验证能力：

```sh
npm run cli -- plugin install ./plugins/git-inspector
npm run cli -- plugin list
npm run cli -- plugin inspect git-inspector
npm run cli -- plugin config set git-inspector maxCommits 10
npm run cli -- plugin enable git-inspector
npm run cli -- plugin run git-inspector change-brief --workspace .
npm run cli -- plugin disable git-inspector
npm run cli -- plugin uninstall git-inspector
```

CLI 同时提供 `plugin test-hook` / `turn` 调试子命令，便于在无图形界面的环境中自动化验证 `code-guard` 的 `beforeToolCall` 阻断行为与 Agent 工具闭环。

## 7. 目录变更与实施计划

### 7.1 新增与修改文件清单

- **新增核心模块**：
  - `src/plugin-types.ts`：协议 v1 类型定义（清单、JSON-RPC 消息、Config Schema、Hook 决策、Snapshot 摘要）。
  - `src/plugin-sdk.ts`：零依赖插件开发 SDK（`definePlugin` / `servePlugin`），同步导出供外部插件引用。
  - `src/plugin-process.ts`：子进程宿主客户端（NDJSON 编解码、超时、取消、反向 Host RPC 路由与权限拦截）。
  - `src/plugin-manager.ts`：插件安装、卸载、启停、配置校验与持久化、热重载、工具汇总与 Hook 执行管线。
  - `src/cli.ts`：本地 CLI 入口，复用 `PluginManager` 与 `runAgent`。
  - `src/ui/plugins.tsx`：桌面端插件管理、配置、详情与运行交互界面。
- **修改现有模块**：
  - `src/offered-tools.ts`、`src/agent.ts`：接入插件工具、提示词片段、生命周期钩子与 `/plugin` 指令。
  - `src/desktop.ts`、`src/bridge.ts`、`src/main.ts`、`src/preload.cts`、`src/ui/app.tsx`、`src/ui/styles.css`、`src/locale.ts`：打通桌面端 IPC、状态同步、目录选择、审批复用与中英文文案。
  - `scripts/build.mjs`、`package.json`：增加 `dist/cli.js` 与 `dist/plugin-sdk.js` 构建输出，配置 `bin` 与测试脚本。
- **新增示例插件**：
  - `plugins/git-inspector/`（`knomi-plugin.json`、`index.mjs`、`README.md`）
  - `plugins/code-guard/`（`knomi-plugin.json`、`index.mjs`、`README.md`）
- **新增测试与文档**：
  - `tests/plugins.test.mjs`：覆盖协议校验、进程隔离、超时回收、权限拒绝、配置热更新、`git-inspector` 工具与命令、`code-guard` 阻断钩子与审批落盘、Mock 模型完整 Agent 回合以及 CLI 命令端到端测试。
  - `docs/plugin-protocol.md`：面向插件开发者的完整协议规范与 SDK 开发指南。
  - `README.md` 与 `README.en.md`：增补插件系统架构说明、安装配置启停教程、两个示例插件的端到端使用用例以及自定义插件开发步骤。

### 7.2 验证标准

1. 原有 `npm test` 全部既有测试用例保持 100% 通过。
2. 新增 `tests/plugins.test.mjs` 全部通过，覆盖桌面后端、Agent 回合、进程隔离与 CLI 全链路。
3. 在真实工作区中通过 CLI 实际演示安装、查看、配置、启用并运行 `git-inspector` 与 `code-guard`，验证两者行为差异与安全拦截效果。
4. 新仓库 `calsigmaq-droid/AI-Agent-Harness-knomi` 推送完整代码与文档，原始仓库 `calsigmaq-droid/knomi` 保持零改动。
