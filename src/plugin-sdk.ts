import { createInterface } from 'node:readline'
import type {
  JsonRpcFailure,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  PluginCommandDeclaration,
  PluginDescribeResult,
  PluginHookName,
  PluginHookPayload,
  PluginHookResult,
  PluginToolDeclaration
} from './plugin-types.js'

export interface PluginInitParams {
  hostVersion: string
  protocolVersion: string
  pluginId: string
  pluginDir: string
  config: Record<string, unknown>
  language: string
  workspace?: string
}

export interface PluginHostClient {
  workspaceList(path?: string): Promise<string>
  workspaceRead(path: string): Promise<string>
  workspaceWrite(path: string, content: string): Promise<string>
  libraryReadGraph(nodeId?: string): Promise<unknown>
  libraryWriteNote(path: string, content: string): Promise<string>
  log(level: 'info' | 'warn' | 'error', message: string): Promise<void>
}

export interface PluginContext {
  config: Record<string, unknown>
  language: string
  workspace?: string
  host: PluginHostClient
}

export interface PluginDefinition {
  tools?: Record<
    string,
    {
      description: string
      parameters: Record<string, unknown>
      handler: (args: Record<string, unknown>, ctx: PluginContext) => Promise<unknown> | unknown
    }
  >
  commands?: Record<
    string,
    {
      title?: string
      description: string
      parameters?: Record<string, unknown>
      requiresWorkspace?: boolean
      handler: (args: Record<string, unknown>, ctx: PluginContext) => Promise<unknown> | unknown
    }
  >
  hooks?: Partial<
    Record<
      PluginHookName,
      (payload: PluginHookPayload, ctx: PluginContext) => Promise<PluginHookResult | void> | PluginHookResult | void
    >
  >
  prompt?: (ctx: PluginContext) => Promise<string | undefined> | string | undefined
  onInitialize?: (params: PluginInitParams, ctx: PluginContext) => Promise<void> | void
  onShutdown?: () => Promise<void> | void
}

export function definePlugin(def: PluginDefinition): PluginDefinition {
  return def
}

export function servePlugin(def: PluginDefinition) {
  let seq = 0
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let config: Record<string, unknown> = {}
  let language = 'zh-CN'
  let workspace: string | undefined

  const writeLine = (msg: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification) => {
    process.stdout.write(JSON.stringify(msg) + '\n')
  }

  const callHost = (method: string, params?: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = 'p-' + String(++seq)
      pending.set(id, { resolve, reject })
      writeLine({ jsonrpc: '2.0', id, method, params })
    })

  const host: PluginHostClient = {
    workspaceList: async (path = '.') => String(await callHost('host/workspace.list', { path })),
    workspaceRead: async (path) => String(await callHost('host/workspace.read', { path })),
    workspaceWrite: async (path, content) => String(await callHost('host/workspace.write', { path, content })),
    libraryReadGraph: async (nodeId) => callHost('host/library.readGraph', nodeId ? { id: nodeId } : {}),
    libraryWriteNote: async (path, content) => String(await callHost('host/library.writeNote', { path, content })),
    log: async (level, message) => {
      await callHost('host/log', { level, message }).catch(() => undefined)
    }
  }

  const currentCtx = (overrideWorkspace?: string, overrideLanguage?: string): PluginContext => ({
    config: { ...config },
    language: overrideLanguage ?? language,
    workspace: overrideWorkspace ?? workspace,
    host
  })

  const handleRequest = async (req: JsonRpcRequest) => {
    const params = (req.params ?? {}) as Record<string, unknown>
    try {
      let result: unknown
      if (req.method === 'plugin/initialize') {
        const init = params as unknown as PluginInitParams
        config = (init.config && typeof init.config === 'object' ? init.config : {}) as Record<string, unknown>
        language = typeof init.language === 'string' ? init.language : 'zh-CN'
        workspace = typeof init.workspace === 'string' && init.workspace ? init.workspace : undefined
        await def.onInitialize?.(init, currentCtx())
        result = { ok: true }
      } else if (req.method === 'plugin/describe') {
        const ws = typeof params.workspace === 'string' && params.workspace ? params.workspace : workspace
        const lang = typeof params.language === 'string' ? params.language : language
        const tools: PluginToolDeclaration[] = Object.entries(def.tools ?? {}).map(([name, t]) => ({
          name,
          description: t.description,
          parameters: t.parameters
        }))
        const commands: PluginCommandDeclaration[] = Object.entries(def.commands ?? {}).map(([name, c]) => ({
          name,
          title: c.title,
          description: c.description,
          parameters: c.parameters,
          requiresWorkspace: c.requiresWorkspace
        }))
        const promptFragment = await def.prompt?.(currentCtx(ws, lang))
        const described: PluginDescribeResult = { tools, commands, ...(promptFragment ? { promptFragment } : {}) }
        result = described
      } else if (req.method === 'plugin/invokeTool') {
        const name = String(params.name ?? '')
        const tool = def.tools?.[name]
        if (!tool) throw new Error(`Unknown plugin tool: ${name}`)
        const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<
          string,
          unknown
        >
        const ws = typeof params.workspace === 'string' && params.workspace ? params.workspace : workspace
        const lang = typeof params.language === 'string' ? params.language : language
        const out = await tool.handler(args, currentCtx(ws, lang))
        result = { output: typeof out === 'string' ? out : JSON.stringify(out, null, 2), data: out }
      } else if (req.method === 'plugin/runCommand') {
        const name = String(params.name ?? '')
        const cmd = def.commands?.[name]
        if (!cmd) throw new Error(`Unknown plugin command: ${name}`)
        const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<
          string,
          unknown
        >
        const ws = typeof params.workspace === 'string' && params.workspace ? params.workspace : workspace
        const lang = typeof params.language === 'string' ? params.language : language
        const out = await cmd.handler(args, currentCtx(ws, lang))
        result = { output: typeof out === 'string' ? out : JSON.stringify(out, null, 2), data: out }
      } else if (req.method === 'plugin/hook') {
        const hookName = String(params.hook ?? '') as PluginHookName
        const handler = def.hooks?.[hookName]
        const ws = typeof params.workspace === 'string' && params.workspace ? params.workspace : workspace
        const lang = typeof params.language === 'string' ? params.language : language
        if (!handler) result = { decision: 'allow' }
        else result = (await handler(params as unknown as PluginHookPayload, currentCtx(ws, lang))) ?? { decision: 'allow' }
      } else if (req.method === 'plugin/shutdown') {
        await def.onShutdown?.()
        writeLine({ jsonrpc: '2.0', id: req.id, result: { ok: true } })
        setImmediate(() => process.exit(0))
        return
      } else {
        throw new Error(`Unsupported RPC method: ${req.method}`)
      }
      writeLine({ jsonrpc: '2.0', id: req.id, result })
    } catch (error) {
      const failure: JsonRpcFailure = {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) }
      }
      writeLine(failure)
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return
    }
    if ('method' in parsed && typeof parsed.method === 'string') {
      if ('id' in parsed && parsed.id !== undefined) {
        void handleRequest(parsed as unknown as JsonRpcRequest)
      }
      return
    }
    if ('id' in parsed && pending.has(String(parsed.id))) {
      const id = String(parsed.id)
      const waiter = pending.get(id)!
      pending.delete(id)
      if ('error' in parsed && parsed.error && typeof parsed.error === 'object') {
        const msg = String((parsed.error as { message?: unknown }).message ?? 'Host RPC error')
        waiter.reject(new Error(msg))
      } else {
        waiter.resolve(parsed.result)
      }
    }
  })
  rl.on('close', () => {
    void Promise.resolve(def.onShutdown?.()).finally(() => process.exit(0))
  })
}
