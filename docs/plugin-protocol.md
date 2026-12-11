# Knomi Plugin Protocol (`knomi.plugin/v1`)

本文档定义 `AI Agent Harness-knomi` 宿主的插件开发协议。开发者只要遵守该协议，就可以在不修改宿主源码的前提下，为本地 AI Agent 扩展工具、快捷命令、上下文提示词和执行期生命周期钩子。

## 1. 目录结构

每个插件是一个独立目录，根目录必须包含 `knomi-plugin.json`：

```text
my-plugin/
  knomi-plugin.json   # 必填：插件清单、权限声明与配置 Schema
  index.mjs           # 入口文件（可按 runtime 字段更换任意语言可执行程序）
  README.md           # 可选：说明文档
```

## 2. 清单规范（`knomi-plugin.json`）

```json
{
  "protocolVersion": "1.0",
  "id": "my-plugin",
  "name": "示例插件",
  "version": "1.0.0",
  "description": "一句话描述插件能力",
  "author": "your-name",
  "entry": "index.mjs",
  "runtime": {
    "command": "node",
    "args": ["index.mjs"]
  },
  "permissions": ["workspace:read"],
  "capabilities": {
    "tools": true,
    "commands": true,
    "hooks": ["beforeToolCall"],
    "promptContributor": false
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "prefix": {
        "type": "string",
        "title": "输出前缀",
        "default": "[ok]"
      }
    }
  }
}
```

### 字段约束

- `protocolVersion`：固定为 `"1.0"`。
- `id`：匹配 `^[a-z0-9][a-z0-9-]{1,47}$`，全局唯一。
- `entry`：必须是插件目录内的相对常规文件路径，禁止 `..` 或指向目录外的软链接。
- `runtime`：可选。省略时默认使用宿主 Node.js 运行 `entry`；也可指定 `python3`、Go 二进制等任意支持 stdio JSON-RPC 2.0 的可执行程序。
- `permissions`：最小权限白名单，仅允许以下值：

| 权限 | 允许调用的宿主能力 |
| --- | --- |
| `workspace:read` | `host/workspace.list`、`host/workspace.read` |
| `workspace:write` | `host/workspace.write`（强制经过宿主 Diff 审批） |
| `library:read` | `host/library.readGraph` |
| `library:write` | `host/library.writeNote`（强制经过宿主 Diff 审批） |
| `exec:git` | 标识插件需执行只读 Git 查询 |
| `hooks:beforeToolCall` | 注册并执行 `beforeToolCall` 钩子 |
| `hooks:afterToolCall` | 注册并执行 `afterToolCall` 钩子 |
| `hooks:turn` | 注册并执行 `beforeTurn` / `afterTurn` 钩子 |

## 3. 进程通信协议（JSON-RPC 2.0 over stdio）

宿主以子进程方式启动插件，禁用敏感环境变量透传，并注入 `KNOMI_PLUGIN_ID`、`KNOMI_PLUGIN_DIR`、`KNOMI_PLUGIN_SDK` 三个上下文变量。双方通过 `stdin` / `stdout` 逐行收发 UTF-8 JSON（NDJSON，单行上限 1 MiB）。插件如需输出诊断日志，应写入 `stderr` 或调用 `host/log`，不要向 `stdout` 打印非 JSON-RPC 文本。

### Host → Plugin 请求

1. `plugin/initialize`
   - 参数：`{ hostVersion, protocolVersion, pluginId, pluginDir, config, language, workspace? }`
   - 返回：`{ ok: true }`
2. `plugin/describe`
   - 参数：`{ workspace?, language }`
   - 返回：`{ tools?: ToolDecl[], commands?: CommandDecl[], promptFragment?: string }`
3. `plugin/invokeTool`
   - 参数：`{ name, arguments, workspace?, language }`
   - 返回：`{ output: string, data?: unknown }`
4. `plugin/runCommand`
   - 参数：`{ name, arguments, workspace?, language }`
   - 返回：`{ output: string, data?: unknown }`
5. `plugin/hook`
   - 参数：`{ hook, prompt?, tool?, args?, output?, failed?, answer?, workspace?, language }`
   - 返回：`{ decision?: 'allow' | 'block', reason?: string, note?: string, promptAddition?: string }`
6. `plugin/shutdown`
   - 返回 `{ ok: true }` 后主动退出进程。

### Plugin → Host 反向请求

- `host/workspace.list({ path? })` → `string`
- `host/workspace.read({ path })` → `string`
- `host/workspace.write({ path, content })` → `string`
- `host/library.readGraph({ id? })` → `object`
- `host/library.writeNote({ path, content })` → `string`
- `host/log({ level, message })` → `{ ok: true }`

## 4. 使用内置 SDK 编写最小插件

宿主通过 `process.env.KNOMI_PLUGIN_SDK` 自动提供零依赖 ESM SDK，也可从 `knomi/plugin-sdk` 导入：

```js
const sdkUrl = process.env.KNOMI_PLUGIN_SDK
const { definePlugin, servePlugin } = await import(sdkUrl)

servePlugin(
  definePlugin({
    tools: {
      count_lines: {
        description: 'Count lines of a workspace file via host RPC.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string' } },
          additionalProperties: false
        },
        async handler(args, ctx) {
          const text = await ctx.host.workspaceRead(String(args.path))
          return { path: args.path, lines: text.split(/\r?\n/).length }
        }
      }
    },
    commands: {
      ping: {
        title: '连通测试',
        description: '返回当前插件配置前缀',
        handler(_args, ctx) {
          return `${ctx.config.prefix || '[ok]'} pong`
        }
      }
    }
  })
)
```

## 5. 本地调试与验证

使用 `--link` 模式安装可在不重复复制目录的情况下直接迭代插件源码：

```sh
npm run build
npm run cli -- plugin install ./path/to/my-plugin --link
npm run cli -- plugin inspect my-plugin
npm run cli -- plugin run my-plugin ping
```
