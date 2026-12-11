import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { VERSION } from './types.js'
import {
  PLUGIN_PROTOCOL_VERSION,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PluginDescribeResult,
  type PluginHostContext,
  type PluginHookPayload,
  type PluginHookResult,
  type PluginManifest,
  type PluginPermission
} from './plugin-types.js'

const MAX_RPC_LINE = 1024 * 1024
const MAX_LOGS = 40

function resolveSdkUrl(): string {
  const candidates = [
    join(import.meta.dirname, 'plugin-sdk.js'),
    join(import.meta.dirname, '..', 'dist', 'plugin-sdk.js')
  ]
  for (const file of candidates) {
    if (existsSync(file)) return pathToFileURL(file).href
  }
  return pathToFileURL(candidates[0]).href
}

export class PluginProcess {
  private child?: ChildProcessWithoutNullStreams
  private seq = 0
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private activeContext?: PluginHostContext
  private logs: string[] = []
  private permissions: Set<PluginPermission>
  private started = false

  constructor(
    readonly manifest: PluginManifest,
    readonly dir: string
  ) {
    this.permissions = new Set(manifest.permissions)
  }

  get recentLogs(): string[] {
    return [...this.logs]
  }

  private pushLog(line: string) {
    const clean = line.replace(/\r?\n/g, ' ').slice(0, 600)
    if (!clean) return
    this.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${clean}`)
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS)
  }

  private assertPermission(perm: PluginPermission) {
    if (!this.permissions.has(perm)) {
      throw new Error(`插件 ${this.manifest.id} 未声明权限 ${perm}`)
    }
  }

  private send(message: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification) {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      throw new Error(`插件进程 ${this.manifest.id} 未运行`)
    }
    const line = JSON.stringify(message)
    if (Buffer.byteLength(line) > MAX_RPC_LINE) {
      throw new Error('插件通信载荷超出 1 MiB 限制')
    }
    this.child.stdin.write(line + '\n')
  }

  private async handleHostCall(req: JsonRpcRequest) {
    const ctx = this.activeContext
    const params = (req.params ?? {}) as Record<string, unknown>
    try {
      let result: unknown
      if (req.method === 'host/log') {
        const level = String(params.level ?? 'info')
        const msg = String(params.message ?? '')
        this.pushLog(`${level.toUpperCase()} ${msg}`)
        result = { ok: true }
      } else if (req.method === 'host/workspace.list') {
        this.assertPermission('workspace:read')
        if (!ctx?.workspace) throw new Error('当前未选择工作区')
        result = await ctx.workspace.list(typeof params.path === 'string' && params.path ? params.path : '.')
      } else if (req.method === 'host/workspace.read') {
        this.assertPermission('workspace:read')
        if (!ctx?.workspace) throw new Error('当前未选择工作区')
        if (typeof params.path !== 'string' || !params.path) throw new Error('缺少文件路径')
        result = await ctx.workspace.read(params.path)
      } else if (req.method === 'host/workspace.write') {
        this.assertPermission('workspace:write')
        if (!ctx?.workspace) throw new Error('当前未选择工作区')
        if (!ctx.approve) throw new Error('当前上下文不支持写入审批')
        const signal = ctx.signal ?? new AbortController().signal
        result = await ctx.workspace.run(
          'write_file',
          { path: params.path, content: params.content },
          ctx.approve,
          signal
        )
      } else if (req.method === 'host/library.readGraph') {
        this.assertPermission('library:read')
        if (!ctx?.library) throw new Error('当前未选择工作区')
        const g = ctx.library.graph()
        const id = typeof params.id === 'string' && params.id ? params.id : undefined
        result = id
          ? {
              revision: g.revision,
              node: g.nodes.find((n) => n.id === id),
              edges: g.edges.filter((e) => e.from === id || e.to === id)
            }
          : {
              revision: g.revision,
              nodes: g.nodes.map((n) => ({ id: n.id, label: n.label, kind: n.kind })),
              edges: g.edges
            }
      } else if (req.method === 'host/library.writeNote') {
        this.assertPermission('library:write')
        if (!ctx?.library) throw new Error('当前未选择工作区')
        if (!ctx.approve) throw new Error('当前上下文不支持写入审批')
        if (typeof params.path !== 'string' || typeof params.content !== 'string') {
          throw new Error('笔记路径与内容必须为字符串')
        }
        const signal = ctx.signal ?? new AbortController().signal
        result = await ctx.library.note(params.path, params.content, ctx.approve, signal)
      } else {
        throw new Error(`未知宿主 RPC 方法: ${req.method}`)
      }
      this.send({ jsonrpc: '2.0', id: req.id, result })
    } catch (error) {
      this.send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) }
      })
    }
  }

  private rejectAll(reason: Error) {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(reason)
      this.pending.delete(id)
    }
  }

  async start(config: Record<string, unknown>, language = 'zh-CN', workspace?: string): Promise<void> {
    if (this.started && this.child && !this.child.killed) return
    const command = this.manifest.runtime?.command ?? process.execPath
    const args = this.manifest.runtime?.args ?? [this.manifest.entry]
    const safeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      USER: process.env.USER ?? '',
      LANG: process.env.LANG ?? 'C.UTF-8',
      TMPDIR: process.env.TMPDIR ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      KNOMI_PLUGIN_ID: this.manifest.id,
      KNOMI_PLUGIN_DIR: this.dir,
      KNOMI_PLUGIN_SDK: resolveSdkUrl(),
      KNOMI_PLUGIN_PERMISSIONS: this.manifest.permissions.join(',')
    }
    const child = spawn(command, args, {
      cwd: this.dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: safeEnv
    })
    this.child = child
    this.started = true

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      if (Buffer.byteLength(line) > MAX_RPC_LINE) {
        this.pushLog('ERROR 插件输出单行超过 1 MiB 上限')
        return
      }
      const trimmed = line.trim()
      if (!trimmed) return
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        this.pushLog('STDOUT ' + trimmed)
        return
      }
      if ('method' in parsed && typeof parsed.method === 'string' && 'id' in parsed && parsed.id !== undefined) {
        void this.handleHostCall(parsed as unknown as JsonRpcRequest)
        return
      }
      if ('id' in parsed && this.pending.has(String(parsed.id))) {
        const id = String(parsed.id)
        const waiter = this.pending.get(id)!
        this.pending.delete(id)
        clearTimeout(waiter.timer)
        if ('error' in parsed && parsed.error && typeof parsed.error === 'object') {
          const msg = String((parsed.error as { message?: unknown }).message ?? '插件执行失败')
          waiter.reject(new Error(msg))
        } else {
          waiter.resolve(parsed.result)
        }
      }
    })

    const errRl = createInterface({ input: child.stderr, crlfDelay: Infinity })
    errRl.on('line', (line) => this.pushLog('STDERR ' + line))

    child.on('error', (err) => {
      this.started = false
      this.pushLog('ERROR ' + err.message)
      this.rejectAll(new Error(`插件 ${this.manifest.id} 启动失败：${err.message}`))
    })
    child.on('exit', (code, sig) => {
      this.started = false
      this.child = undefined
      if (this.pending.size) {
        this.rejectAll(new Error(`插件 ${this.manifest.id} 进程异常退出 (${sig ?? code ?? 'unknown'})`))
      }
    })

    await this.request(
      'plugin/initialize',
      {
        hostVersion: VERSION,
        protocolVersion: PLUGIN_PROTOCOL_VERSION,
        pluginId: this.manifest.id,
        pluginDir: this.dir,
        config,
        language,
        workspace
      },
      undefined,
      8000
    )
  }

  async request<T>(
    method: string,
    params: Record<string, unknown>,
    ctx?: PluginHostContext,
    timeoutMs = 30000
  ): Promise<T> {
    if (!this.child || !this.started) {
      throw new Error(`插件 ${this.manifest.id} 未处于运行状态`)
    }
    const previousCtx = this.activeContext
    if (ctx) this.activeContext = ctx
    const id = 'h-' + String(++this.seq)
    const signal = ctx?.signal
    try {
      return await new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          const waiter = this.pending.get(id)
          if (!waiter) return
          this.pending.delete(id)
          clearTimeout(waiter.timer)
          try {
            this.send({ jsonrpc: '2.0', method: 'plugin/cancel', params: { id } })
          } catch {
            // ignore
          }
          reject(new Error('插件调用已取消'))
        }
        if (signal?.aborted) {
          reject(new Error('插件调用已取消'))
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          if (!this.pending.delete(id)) return
          reject(new Error(`插件 ${this.manifest.id} 调用 ${method} 超时 (${timeoutMs}ms)`))
        }, timeoutMs)
        this.pending.set(id, {
          resolve: (v) => {
            signal?.removeEventListener('abort', onAbort)
            resolve(v as T)
          },
          reject: (e) => {
            signal?.removeEventListener('abort', onAbort)
            reject(e)
          },
          timer
        })
        try {
          this.send({ jsonrpc: '2.0', id, method, params })
        } catch (err) {
          signal?.removeEventListener('abort', onAbort)
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    } finally {
      this.activeContext = previousCtx
    }
  }

  async describe(ctx?: PluginHostContext): Promise<PluginDescribeResult> {
    return this.request<PluginDescribeResult>(
      'plugin/describe',
      { workspace: ctx?.workspace?.root, language: ctx?.language ?? 'zh-CN' },
      ctx,
      5000
    )
  }

  async invokeTool(
    name: string,
    args: Record<string, unknown>,
    ctx?: PluginHostContext
  ): Promise<{ output: string; data?: unknown }> {
    return this.request<{ output: string; data?: unknown }>(
      'plugin/invokeTool',
      {
        name,
        arguments: args,
        workspace: ctx?.workspace?.root,
        language: ctx?.language ?? 'zh-CN'
      },
      ctx,
      30000
    )
  }

  async runCommand(
    name: string,
    args: Record<string, unknown>,
    ctx?: PluginHostContext
  ): Promise<{ output: string; data?: unknown }> {
    return this.request<{ output: string; data?: unknown }>(
      'plugin/runCommand',
      {
        name,
        arguments: args,
        workspace: ctx?.workspace?.root,
        language: ctx?.language ?? 'zh-CN'
      },
      ctx,
      30000
    )
  }

  async hook(payload: PluginHookPayload, ctx?: PluginHostContext): Promise<PluginHookResult> {
    return this.request<PluginHookResult>(
      'plugin/hook',
      { ...payload, workspace: payload.workspace ?? ctx?.workspace?.root, language: ctx?.language ?? 'zh-CN' },
      ctx,
      5000
    )
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child) return
    try {
      await this.request('plugin/shutdown', {}, undefined, 1500)
    } catch {
      // fall through to kill
    }
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL')
          resolve()
        }, 1200)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    this.child = undefined
    this.started = false
    this.rejectAll(new Error(`插件 ${this.manifest.id} 已停止`))
  }
}
