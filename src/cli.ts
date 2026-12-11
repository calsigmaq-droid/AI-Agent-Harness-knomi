import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { runAgent } from './agent.js'
import { ConfigFile } from './config.js'
import { ProjectLibrary } from './library.js'
import { PluginManager } from './plugin-manager.js'
import type { PluginHookName, PluginHostContext } from './plugin-types.js'
import { Workspace } from './workspace.js'

function defaultHome(): string {
  if (process.env.KNOMI_HOME) return resolve(process.env.KNOMI_HOME)
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'knomi')
  if (process.platform === 'win32') return join(process.env.APPDATA || homedir(), 'knomi')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'knomi')
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
      } else {
        const key = token.slice(2)
        const next = args[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(token)
    }
  }
  return { positional, flags }
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function usage(): string {
  return [
    'AI Agent Harness-knomi CLI',
    '',
    'Usage:',
    '  knomi plugin list [--json]',
    '  knomi plugin inspect <id> [--json]',
    '  knomi plugin install <dir> [--link] [--disabled]',
    '  knomi plugin uninstall <id>',
    '  knomi plugin enable <id>',
    '  knomi plugin disable <id>',
    '  knomi plugin config show <id>',
    '  knomi plugin config set <id> <key> <value>',
    '  knomi plugin run <id> <command-or-tool> [--tool] [--args <json>] [--workspace <dir>] [--approve]',
    '  knomi plugin test-hook <beforeTurn|beforeToolCall|afterToolCall|afterTurn> --payload <json> [--workspace <dir>]',
    '  knomi turn <prompt> [--workspace <dir>] [--model <id>] [--approve]'
  ].join('\n')
}

function makeContext(
  home: string,
  workspaceFlag?: string | boolean,
  autoApprove = false
): PluginHostContext {
  const wsPath = typeof workspaceFlag === 'string' && workspaceFlag ? realpathSync(resolve(workspaceFlag)) : undefined
  const workspace = wsPath ? new Workspace(wsPath, home) : undefined
  const library = wsPath ? new ProjectLibrary(home, wsPath) : undefined
  const approve = async (change: { path: string; scope?: string }) => {
    if (autoApprove) return true
    process.stderr.write(`[knomi] 需要写入批准：${change.path}（添加 --approve 可在 CLI 中批准写入）\n`)
    return false
  }
  return { workspace, library, approve, language: 'zh-CN' }
}

async function main() {
  const argv = process.argv.slice(2)
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    console.log(usage())
    return
  }
  const homeDir = defaultHome()
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const home = realpathSync(homeDir)
  const manager = new PluginManager(home)

  try {
    const [group, ...rest] = argv
    if (group === 'plugin') {
      const [action, ...actionRest] = rest
      const { positional, flags } = parseFlags(actionRest)
      const ctx = makeContext(home, flags.workspace, flags.approve === true)

      if (action === 'list') {
        await manager.ensureStarted(ctx)
        const list = manager.list()
        if (flags.json) {
          console.log(JSON.stringify(list, null, 2))
          return
        }
        if (!list.length) {
          console.log('尚未安装任何插件。使用 `knomi plugin install <dir>` 安装插件。')
          return
        }
        for (const p of list) {
          const caps = [
            p.tools.length ? `tools:${p.tools.length}` : '',
            p.commands.length ? `commands:${p.commands.length}` : '',
            p.hooks.length ? `hooks:${p.hooks.join(',')}` : ''
          ]
            .filter(Boolean)
            .join(' ')
          console.log(`${p.id}\tv${p.version}\t[${p.status}]\t${p.name}${caps ? '\t(' + caps + ')' : ''}`)
        }
        return
      }

      if (action === 'inspect') {
        const id = positional[0]
        if (!id) throw new Error('请提供插件 ID：knomi plugin inspect <id>')
        await manager.ensureStarted(ctx)
        const info = manager.inspect(id)
        if (flags.json) {
          console.log(JSON.stringify(info, null, 2))
          return
        }
        console.log(`${info.name} (${info.id} v${info.version}) [${info.status}]`)
        console.log(`描述: ${info.description}`)
        console.log(`目录: ${info.dir} (${info.mode})`)
        console.log(`权限: ${info.permissions.join(', ') || '无'}`)
        console.log(`钩子: ${info.hooks.join(', ') || '无'}`)
        console.log(`工具: ${info.tools.map((t) => t.qualifiedName).join(', ') || '无'}`)
        console.log(`命令: ${info.commands.map((c) => c.name).join(', ') || '无'}`)
        console.log(`配置: ${JSON.stringify(info.config)}`)
        if (info.lastError) console.log(`错误: ${info.lastError}`)
        return
      }

      if (action === 'install') {
        const dir = positional[0]
        if (!dir) throw new Error('请提供插件目录路径：knomi plugin install <dir>')
        const installed = await manager.install(dir, {
          link: flags.link === true,
          enable: flags.disabled !== true,
          ctx
        })
        console.log(
          `已安装插件 ${installed.name} (${installed.id} v${installed.version})，当前状态：${installed.status}`
        )
        return
      }

      if (action === 'uninstall') {
        const id = positional[0]
        if (!id) throw new Error('请提供插件 ID：knomi plugin uninstall <id>')
        await manager.uninstall(id)
        console.log(`已卸载插件 ${id}`)
        return
      }

      if (action === 'enable' || action === 'disable') {
        const id = positional[0]
        if (!id) throw new Error(`请提供插件 ID：knomi plugin ${action} <id>`)
        const updated = await manager.setEnabled(id, action === 'enable', ctx)
        console.log(`插件 ${updated.id} 已${updated.enabled ? '启用' : '停用'}（状态：${updated.status}）`)
        if (updated.lastError) console.error(`错误：${updated.lastError}`)
        return
      }

      if (action === 'config') {
        const [sub, id, key, value] = positional
        if (!sub || !id) throw new Error('用法：knomi plugin config show <id> | set <id> <key> <value>')
        await manager.ensureStarted(ctx)
        if (sub === 'show') {
          console.log(JSON.stringify(manager.inspect(id).config, null, 2))
          return
        }
        if (sub === 'set') {
          if (!key || value === undefined) throw new Error('用法：knomi plugin config set <id> <key> <value>')
          const updated = await manager.configure(id, { [key]: parseJsonValue(value) }, ctx)
          console.log(`已更新 ${updated.id} 配置：${JSON.stringify(updated.config)}`)
          return
        }
        throw new Error(`未知 config 子命令：${sub}`)
      }

      if (action === 'run') {
        const [id, target] = positional
        if (!id || !target) throw new Error('用法：knomi plugin run <id> <command-or-tool> [--tool] [--args <json>]')
        const rawArgs = typeof flags.args === 'string' ? JSON.parse(flags.args) : {}
        const kind = flags.tool === true ? 'tool' : 'command'
        const res = await manager.runCommand(id, target, rawArgs as Record<string, unknown>, ctx, kind)
        if (flags.json) console.log(JSON.stringify(res, null, 2))
        else console.log(res.output)
        return
      }

      if (action === 'test-hook') {
        const hookName = positional[0] as PluginHookName | undefined
        if (!hookName) throw new Error('请指定钩子名：beforeTurn | beforeToolCall | afterToolCall | afterTurn')
        const payload = typeof flags.payload === 'string' ? JSON.parse(flags.payload) : {}
        const outcome = await manager.runHook(hookName, payload as Record<string, unknown>, ctx)
        console.log(JSON.stringify(outcome, null, 2))
        return
      }

      throw new Error(`未知 plugin 子命令：${String(action ?? '')}\n\n${usage()}`)
    }

    if (group === 'turn') {
      const { positional, flags } = parseFlags(rest)
      const prompt = positional.join(' ').trim()
      if (!prompt) throw new Error('请提供输入提示词：knomi turn "<prompt>"')
      const ctx = makeContext(home, flags.workspace, flags.approve === true)
      const configFile = new ConfigFile(join(home, 'models.json'))
      const modelId = typeof flags.model === 'string' ? flags.model : 'demo'
      const model = modelId === 'demo' ? undefined : configFile.read().models.find((m) => m.id === modelId)
      if (modelId !== 'demo' && !model) throw new Error(`未找到模型配置：${modelId}`)
      const controller = new AbortController()
      await runAgent({
        prompt,
        history: [],
        memory: '',
        model,
        workspace: ctx.workspace,
        library: ctx.library,
        plugins: manager,
        signal: controller.signal,
        approve: ctx.approve!,
        onText: (delta) => process.stdout.write(delta),
        onTool: (trace) => {
          const head = trace.split('\n')[0]
          process.stderr.write(`[tool] ${head}\n`)
        }
      })
      process.stdout.write('\n')
      return
    }

    throw new Error(`未知命令：${group}\n\n${usage()}`)
  } finally {
    await manager.stopAll()
  }
}

main().catch((err) => {
  console.error('错误：' + (err instanceof Error ? err.message : String(err)))
  process.exitCode = 1
})
