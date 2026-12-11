# AI Agent Harness-knomi

简体中文 · [English](README.en.md)

**Know me. Know my work.** 本仓库基于 [knomi](https://github.com/calsigmaq-droid/knomi) 分支演进，在保留原有桌面 coding agent、项目知识图谱与本地记忆能力的基础上，新增了基于 `knomi.plugin/v1` 协议的本地插件扩展架构（支持桌面端与 CLI 双形态）。

| 开发者 | 联系邮箱 |
| --- | --- |
| **caishiqian** | **[2509600157@qq.com](mailto:2509600157@qq.com)** |

第一次接手一个仓库，你可能会问：“程序从哪里启动？”一个月后，问题会变成：“当时为什么还要兼容那一版归档？”第一个问题可以沿着代码找到答案，第二个问题往往只存在于某位开发者的记忆里。knomi 想把这两种知识放在同一张工作台上。

名字取自 *know me*。我们想做的“懂我，懂你”，是让开发者核实过的关系、走过的排查路径、愿意留下的经验和偏好，能被下一次对话接着使用。你可以让它结对读代码，让它照团队约定执行任务，也可以让它以导师的身份拆解陌生模块。它该扮演什么角色，由你写下的约定、挂载的 Skill 和授予的权限决定。

![knomi 分析自己的 TypeScript 工程，右侧画布展示入口与依赖](docs/images/readme-project.png)

*实机截图。左侧是可恢复的项目会话，中央是分析结果，右侧选中了 knomi 自己的 main.ts 入口。点击图谱节点可以查看说明和证据路径。*

## 五分钟开始

需要 **Node.js 22.16+**、npm 和图形桌面。在源码目录运行以下命令。

```sh
npm ci
npm run build
npm start
```

也可以直接使用本地 CLI 管理与运行插件（无需图形界面）：

```sh
npm run cli -- --help
```

### 开始第一次对话

首次打开 knomi 会自动进入本地账号 **me**，无需注册。点击输入框里的 **选择工作区**，打开你想了解的项目文件夹。第一次可以选用 **本地演示**，点 **梳理项目结构** 并发送。完成后打开 **项目知识图谱**，看看程序从哪里启动、各组件如何关联。

![knomi 新对话界面，输入框内可选择工作区和模型，下方可打开项目知识图谱](docs/images/start-using-cn.png)

### 连接模型 API

要围绕具体的代码问题继续对话，可以接入自己的模型 API。

1. 打开 **设置 → 模型配置**。选择预置的 DeepSeek，或添加兼容 OpenAI Chat Completions 的服务。
2. 填入服务地址、模型 ID 和 API Key。以 DeepSeek 为例，地址是 `https://api.deepseek.com`，模型可用 `deepseek-flash`。兼容网关如使用 `/v1` 前缀，请将前缀包含在服务地址中。
3. 点 **保存并使用**，然后在输入框右下角确认模型名称。也可以在启动 knomi 的环境中设置 `DEEPSEEK_API_KEY`，供官方 DeepSeek 地址使用。[配置示例](config.example.json) · [DeepSeek 官方文档](https://api-docs.deepseek.com/zh-cn/)

knomi 当前是本地应用。SQLite 保存聊天与档案，模型配置保存在本机用户目录。选择远程模型后，当前请求所需的文本、附件及工具结果会发送至该服务。在线登录、云同步与 Skill 市场的服务端尚未上线。

## 插件系统使用教程与用例

`AI Agent Harness-knomi` 通过独立的子进程插件协议（`knomi.plugin/v1`，JSON-RPC 2.0 over stdio）扩展宿主能力。宿主本身不硬编码具体插件业务，所有插件均以独立目录形式安装到 `$KNOMI_HOME/plugins/`，声明最小权限并在崩溃时与主进程隔离。

一套插件一次安装后，可同时在三个入口生效：

- **桌面端「插件」页面**：点击左上角侧栏 **插件**，可视化安装本地插件或仓库内置示例、查看详情与日志、按 Schema 表单修改配置、启停插件，以及交互式运行命令和工具。
- **本地 CLI（`npm run cli` / `knomi`）**：适合终端脚本、CI 预检与无图形界面的本地开发调试。
- **对话回合自动注入**：已启用插件的工具（统一命名为 `plugin__<id>__<tool>`）、提示词片段和生命周期钩子（`beforeTurn` / `beforeToolCall` / `afterToolCall` / `afterTurn`）会自动接入模型循环；在对话框中也可直接发送 `/plugin <id> <command>`，即使处于「本地演示」模式也可运行。

### 随仓提供的两个差异化插件

为了验证宿主扩展机制并非把功能写死在主程序中，本仓库在 `plugins/` 目录下提供了两个实现方式和职责截然不同的插件：

| 维度 | `git-inspector`（只读外部工具型） | `code-guard`（主动拦截与宿主反向调用型） |
| --- | --- | --- |
| 扩展目标 | 补齐 knomi 默认忽略 `.git` 目录导致缺少版本控制视野的空白 | 在模型修改源码前实施安全护栏，并将扫描报告经审批写入项目笔记 |
| 核心机制 | 仅允许只读 `git` 子命令白名单，注册 4 个工具 + 1 个摘要命令 + 动态分支提示词 | 不启动任何外部子命令；全部文件读取与落盘均走宿主反向 RPC，并挂载 `beforeToolCall` / `afterToolCall` 钩子 |
| 权限声明 | `workspace:read`、`exec:git` | `workspace:read`、`library:write`、`hooks:beforeToolCall`、`hooks:afterToolCall` |
| 典型输出 | 分支状态、Diff、提交历史、行级 Blame、Markdown 变更摘要 | 实时阻断高危写入、工作区规范扫描、带原生 Diff 审批的审计笔记 |

更多协议细节与源码说明见 [插件协议规范](docs/plugin-protocol.md)、[技术设计方案](docs/plugin-technical-design.md)、[git-inspector 说明](plugins/git-inspector/README.md) 与 [code-guard 说明](plugins/code-guard/README.md)。

### 教程一：在桌面端安装、配置并运行插件

1. 启动桌面端 `npm start`，在左侧导航栏点击 **插件**。
2. 在页面顶部的 **仓库内置示例插件** 区域，点击 `git-inspector` 和 `code-guard` 右侧的 **安装**；如果要加载你自己的插件目录，点击右上角 **安装本地插件** 并选择包含 `knomi-plugin.json` 的文件夹。
3. 点击任意插件卡片上的 **查看详情**，可以核对插件声明的权限、注册工具名、快捷命令、生命周期钩子和最近运行日志。
4. 点击 **配置**，桌面端会根据插件清单中的 `configSchema` 自动渲染表单：
   - 在 `git-inspector` 中将 `maxCommits` 设为 `10`、`defaultBaseBranch` 设为 `main`。
   - 在 `code-guard` 中开启 `blockSecretWrites`，并在 `forbiddenPatterns` 中按行追加团队禁用规则（如 `eval\(`、`console\.debug\(`）。
5. 点击卡片上的 **运行**，选择目标命令（例如 `change-brief` 或 `audit-report`）并填写 JSON 参数即可立即执行。若执行 `code-guard` 的 `audit-report` 并传入 `{"saveToLibrary": true}`，宿主会自动弹出原生 Diff 审批卡片，确认后才写入项目笔记 `files/code-guard-report.md`。
6. 需要临时关闭某插件时，直接点击 **停用**，该插件子进程立即停止，其工具与钩子不再进入后续对话。

### 教程二：使用 CLI 管理插件（安装、查看、配置、启停与执行）

先执行一次构建，确保 `dist/cli.js` 和 `dist/plugin-sdk.js` 已生成：

```sh
npm run build
```

按以下顺序完成全流程操作（开发调试自己的插件时可追加 `--link` 以软链接方式安装，修改代码后无需重新复制）：

```sh
# 1. 安装两个插件
npm run cli -- plugin install ./plugins/git-inspector
npm run cli -- plugin install ./plugins/code-guard --link

# 2. 列出已安装插件及运行状态
npm run cli -- plugin list

# 3. 查看插件权限、工具、命令、钩子与当前配置
npm run cli -- plugin inspect git-inspector
npm run cli -- plugin inspect code-guard

# 4. 修改并查看配置（自动校验 configSchema；secret 字段展示时脱敏）
npm run cli -- plugin config set git-inspector maxCommits 10
npm run cli -- plugin config show git-inspector

# 5. 直接运行插件快捷命令或工具
npm run cli -- plugin run git-inspector change-brief --workspace .
npm run cli -- plugin run code-guard audit-report --workspace .
npm run cli -- plugin run git-inspector git_status --tool --workspace .

# 6. 停用、重新启用与卸载
npm run cli -- plugin disable code-guard
npm run cli -- plugin enable code-guard
npm run cli -- plugin uninstall code-guard
```

### 典型用例演示

#### 用例 1：代码评审前一键生成分支变更摘要（`git-inspector`）

在桌面端对话输入框输入 `/plugin git-inspector change-brief`，或在终端运行：

```sh
npm run cli -- plugin run git-inspector change-brief --workspace .
```

实测输出（直接读取当前仓库工作区与 Git 历史）：

```markdown
# Git 变更摘要

- 当前分支：`feat/plugin-harness`
- 默认基准分支：`main`
- 暂存改动：0 项
- 未暂存改动：11 项
- 未跟踪文件：10 项

## 未暂存 Diff 统计
...
## 最近 10 条提交
- `6c80f9d` (2026-12-08 · caishiqian) Add branching into a new chat from an assistant reply
```

接入远程模型后，还可以直接在聊天中问：“对比当前分支和 `main` 的未暂存改动，解释 `src/agent.ts` 为什么新增了钩子逻辑”。模型会自动调用 `plugin__git_inspector__git_status`、`plugin__git_inspector__git_diff` 与 `plugin__git_inspector__git_blame_range` 获取证据。

#### 用例 2：写入前自动拦截硬编码密钥与危险 API（`code-guard`）

启用 `code-guard` 后，每当模型调用内置 `write_file` 准备修改工作区文件，宿主都会先触发 `beforeToolCall` 钩子。可以用 CLI 直接演练拦截效果：

```sh
npm run cli -- plugin test-hook beforeToolCall --workspace . \
  --payload '{"tool":"write_file","args":{"path":"demo.ts","content":"const key = \"sk-1234567890abcdefghijklmno\""}}'
```

实测返回：

```json
{
  "blocked": {
    "pluginId": "code-guard",
    "reason": "写入 demo.ts 被安全策略拒绝：第 1 行命中规则「API Secret Key (sk-...)」（共 1 处违规）。"
  },
  "notes": [],
  "promptAdditions": []
}
```

在真实 Agent 对话回合中，该写入会被宿主直接中止且不会落盘；拦截原因会作为工具结果返回给模型，促使模型改用环境变量后重新发起写入。安全写入完成后，`afterToolCall` 钩子还会自动附带提醒，建议运行测试核验改动。

#### 用例 3：生成工作区规范审计报告并经审批归档到项目笔记（`code-guard`）

在终端或桌面端运行 `audit-report` 并开启保存选项：

```sh
npm run cli -- plugin run code-guard audit-report --workspace . \
  --args '{"saveToLibrary": true}' --approve-writes
```

插件先通过 `host/workspace.list` 和 `host/workspace.read` 逐个检查白名单后缀的源码文件，汇总疑似密钥、禁用正则、TODO/FIXME 技术债与超大文件；随后调用 `host/library.writeNote`。在桌面端该写入会触发原生 Diff 审批卡片，CLI 下需显式传入 `--approve-writes` 才会写入 `files/code-guard-report.md`，确保插件无法绕过宿主安全边界静默改写文件。

### 开发你自己的插件（3 分钟上手）

新建任意目录（如 `my-plugin/`），放入清单 `knomi-plugin.json` 与入口文件 `index.mjs`：

```json
{
  "protocolVersion": "1.0",
  "id": "line-counter",
  "name": "代码行数统计",
  "version": "1.0.0",
  "description": "统计工作区指定文件的行数",
  "entry": "index.mjs",
  "permissions": ["workspace:read"],
  "capabilities": { "tools": true, "commands": true }
}
```

```js
const { definePlugin, servePlugin } = await import(process.env.KNOMI_PLUGIN_SDK)

servePlugin(
  definePlugin({
    tools: {
      count_lines: {
        description: 'Count lines of a workspace file.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string' } },
          additionalProperties: false
        },
        async handler(args, ctx) {
          const content = await ctx.host.workspaceRead(String(args.path))
          return { path: args.path, lines: content.split(/\r?\n/).length }
        }
      }
    }
  })
)
```

通过 `npm run cli -- plugin install ./my-plugin --link` 或桌面端 **安装本地插件** 即可加载。完整的协议消息、权限表与非 Node.js 运行时说明见 [docs/plugin-protocol.md](docs/plugin-protocol.md)。

## 一张人和 agent 都能读的项目图

从 **梳理项目结构** 开始，knomi 会读清单、入口声明和模块引用，区分“目录包含”“正式入口”“代码引用”和“外部依赖”。开发者可以在画布里平移、缩放、按节点查看上下游；agent 则可以在普通对话中按需查询同一份知识。例如，“这个模块的上游是谁？”和“给这个入口补充一条迁移说明”可以连续发生在同一个会话里。

图谱可用于新人入门，也适合给技术交接留下一个可核对的起点。引用一条关系时，可以顺着证据路径回到仓库；准备归档时，可以直接阅读生成的组件 Markdown。

| 设计 | 如何工作 |
| --- | --- |
| 一个工程，一份图 | 工程的规范路径派生稳定 ID。该工程在 knomi 的独立数据目录中拥有一份 `graph.json`，多个聊天共用它 |
| 带证据的更新 | 节点和有向边使用稳定标识，写入携带 `baseRevision`。过期修改会要求重新读取，复扫会保留人工维护的节点和删除意图 |
| 面向人和模型的两种读取方式 | 画布、按需读取工具和 `components.md` 使用同一份图谱。组件 Markdown 带生成版本，发生中断后可从已提交图谱重建 |
| 独立的项目资料 | **项目附加文件** 展开目录树，右侧预览正文。经验笔记和导入资料放在 `files/`，工程根目录不会因为分析多出一个隐藏目录 |

仓库随附的示例有 19 个节点、43 条关系，来自一次真实的 Claude Code 参考目录分析，说明重新编写，证据路径保持相对。扩展目录也包含 knomi 运行时实际加载的内置 Skill。[扩展与安装说明](extensions/README.md) · [示例图谱](extensions/graphs/claude-code/graph.json) · [组件说明](extensions/graphs/claude-code/components.md)

![随附图谱中的 diff 组件、注册入口和证据](docs/images/readme-graph-detail.png)

### 图谱 TODO

当前基础扫描有文件数与模块采样上限，文件命名识别的入口会标为候选。包清单与部分 JS/TS 模块关系已有自动分析，复杂的跨语言调用仍需要查源码、补证据。

- [ ] 扩展语言和解析器覆盖，优先处理 TypeScript 路径别名、动态导入与常见多包工作区。
- [ ] 按文件变更更新受影响的节点，支持文件移动后的证据重新定位。
- [ ] 为人工补充提供变更历史、图谱差异视图和可审阅的合并。

## knomi 怎样记住你

| 层次 | 谁决定内容 | 何时进入上下文 |
| --- | --- | --- |
| 个人项目记忆 | 你在 **记忆** 中维护的偏好、约定和经验，按账号与工作区组合保存 | 相同账号再次进入相同工程时加载，跨会话和重启复用 |
| 团队项目约定 | 工程根目录的 `KNOMI.md`，可随项目版本管理 | 每轮重新读取，适合共享测试命令、目录边界和团队习惯 |
| 项目知识 | 图谱、组件文档和附加笔记 | 模型收到简短索引，需要时读取相关节点、笔记和源码 |
| 对话轨迹 | 原始消息、工具结果和已完成的步骤 | 对话按轮持久化；旧轮次达到预算阈值后压缩成续聊摘要，原文仍可回看和导出 |

例如，写下“归档格式增加字段时，必须验证旧会话仍可导入”。下次在这个项目里让 knomi 修改归档，它就能把这条经验与源码一起考虑。当前长期偏好由用户明确维护；从日常工作中提炼候选经验、再由你确认写入，是后续方向。

![按账号和工作区保存开发约定](docs/images/readme-memory.png)

## 让一次对话成为交接材料

把鼠标移到左侧的会话条目，会出现置顶按钮和 **…**。悬停或点击 **…**，选择 **分享会话 → 保存 Markdown**，即可把该会话保存为可分享、可回导的文件。项目、置顶和最近对话都支持这个菜单，也可以在这里改名或删除聊天。删除前会显示会话名称，需要再点一次 **确认删除**。

消息下方可以导出单条；右上角可以导出当前会话；**聊天记录** 页面可以导出整个账号或本机全部账号。Markdown 前半部分适合阅读，末尾带可回导的明文数据。JSON 适合自动化迁移。knomi 原生归档保留消息 ID、附件和过程记录，跨账号导入无需凭证。合并会去重，遇到同 ID 异文时可选择独立副本。

同一导入入口也可以接收其他应用的**文本聊天**。解压下载的导出包后，选择其中的 JSON 文件即可。

| 输入 | 导入范围 |
| --- | --- |
| ChatGPT `conversations.json` | 沿 `current_node` 的父链导入当前可见分支，旁支不会被拼进同一次对话 |
| Claude 导出 JSON | 读取 `chat_messages` 中的人类与助手文本，包括文本内容块 |
| 通用消息 JSON | 接受 `{ "messages": [...] }` 或 `role/content` 数组。第三方附件、账号凭据和系统提示不会作为可执行指令导入 |

收到同事的 knomi 归档后，可把它合并到自己的本地档案，再选择本机的工作区继续。聊天分享与项目资料分开，你可以分别挑选会话、图谱或笔记。导出文件是明文，所选范围中的聊天内容和原生附件会随文件一起交付。

![聊天记录的 Markdown 导出与合并导入](docs/images/readme-history.png)

### 用本地档案整理对话

点击左下角的账号名，可以新建或切换本地档案，例如把工作和学习的对话分开保存。要整理在 **me** 中积累的对话，在 **合并 me 的聊天记录** 下选中目标档案，点击 **合并到此账号**。原记录仍保留在 **me** 中。需要单独归档时，切换到目标档案，在 **聊天记录** 中导出当前账号即可。

本地档案之间可以免密码切换，建议仅用于整理自己的对话。多人共用一台电脑时，请各自使用独立的操作系统账号。

![knomi 账号面板，可切换本地档案，并选择接收 me 聊天记录的目标账号](docs/images/change-user-cn.png)

## 其他桌面能力

- **会话可独立于项目。** 全局「新对话」默认无项目，发送后可在「最近对话」找到。从项目行新建会话时会预选该目录，发送前可悬停项目选择器，点右侧的 **×** 解除关联。已有项目的会话改选其他目录时，knomi 会带着未发送的草稿打开新会话，原记录保留在原项目。
- **侧栏项目管理。** 在项目行的 **…** 菜单中可设置当前账号的侧栏显示名，输入框继续显示真实目录名。删除前会列出目录和关联会话数量；确认后移除该项目及当前账号下的关联会话，保留工程文件、项目资料和记忆。
- **可见的上下文预算。** 默认窗口为 **300,000 tokens**。在 **设置 → 通用** 可调整每轮模型调用次数（默认 **2,000**）和单次普通调用输出上限（默认 **20,000 tokens**）。模型选择器左侧的圆环显示 API 用量或本地估算。实际窗口和输出能力取决于模型服务。
- **长任务中的工具结果。** 最新工具批次优先传回原文，更早的结果在请求中变成有预算的摘要。原文保存在本地会话，agent 可按引用分段回读。超出单次输入预算的最新大结果也可分页读取。[设计与参考](docs/tool-context.md)
- **过程与答案分开。** 工具调用、步骤说明和供应商实际返回的可展示思考输出进入限高滚动区。正式答案完成后过程区自动收起，仍可随时展开。
- **面板随工作流调整。** 拖动侧栏和右侧详情的分界线改变宽度。macOS 使用 `⌘ +`、`⌘ −`、`⌘ 0` 放大、缩小和复位；Windows、Linux 使用 `Ctrl`。内置网页聚焦时同样适用。
- **权限与资料。** 读写限定在选定工程及项目资料范围。支持写前预览、三档授权、Markdown Skill，以及文件、文件夹和图片的选择、拖放或粘贴。
- **联网与调度。** agent 可以搜索公开网页、核对来源并在右侧阅读。定时任务按保存的模型与权限运行，结果进入独立会话。桌面进程存活时执行，重启后对错过的计划至多补一次。

## 工程导览

```text
src/main.ts, preload.cts    Electron 窗口、IPC 与原生对话框
src/ui/                    React 对话界面、插件管理、图谱、浏览器和设置
src/agent.ts, provider.ts  模型回合、SSE 流、插件钩子与工具调用
src/plugin-*.ts            插件协议类型、SDK、子进程通信与生命周期管理
src/cli.ts                 本地无界面 CLI（插件管理与回合执行）
src/context.ts, store.ts   上下文预算、摘要与本地记录
src/project-scan.ts        从工程提取入口和依赖证据
src/library.ts             项目资料、图谱版本和 Markdown 生成
plugins/                   两个独立示例插件（git-inspector、code-guard）
extensions/                内置 Skill 与便携知识图谱示例
tests/                     核心回归、插件隔离与 CLI/Agent 端到端测试
scripts/, docs/            构建、分发、设计记录与实机截图
```

| 命令 | 用途 |
| --- | --- |
| `npm test` | 编译 TypeScript，构建主进程/CLI/SDK/渲染进程，运行全部回归与插件测试 |
| `npm run cli -- <args>` | 运行本地插件与对话 CLI |
| `npm run test:desktop` | 在有图形会话的机器上使用临时档案运行 Electron 端到端测试 |
| `npm run package` | 为当前系统和架构生成桌面应用；另可指定 `win32 x64`、`linux x64` 或 `darwin arm64` |

主进程持有 SQLite、模型连接、文件工具及任务调度，渲染进程通过隔离的 preload 访问这些能力。`KNOMI_HOME` 可以指定独立数据目录，适合学习或测试。更多设计细节见 [架构与数据模型](docs/knomi-v1.md)、[项目工作台](docs/knomi-v0.2-design.md) 和 [设置与网页工具](docs/knomi-v0.3.md)。

knomi 原创部分采用 [MIT License](LICENSE)。依赖与参考资料说明见 [Third-party notices](THIRD_PARTY_NOTICES.md)。
