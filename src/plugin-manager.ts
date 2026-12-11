import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ToolDefinition } from './offered-tools.js'
import { PluginProcess } from './plugin-process.js'
import {
  PLUGIN_HOOKS,
  PLUGIN_PERMISSIONS,
  PLUGIN_PROTOCOL_VERSION,
  SECRET_MASK,
  qualifyPluginToolName,
  type BundledPluginCandidate,
  type PluginCommandDeclaration,
  type PluginConfigField,
  type PluginConfigSchema,
  type PluginDescribeResult,
  type PluginHookName,
  type PluginHookPayload,
  type PluginHostContext,
  type PluginManifest,
  type PluginPermission,
  type PluginRegistryEntry,
  type PluginRunResult,
  type PluginSummary,
  type PluginToolDeclaration
} from './plugin-types.js'

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/
const TOOL_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/
const EMPTY_SCHEMA: PluginConfigSchema = { type: 'object', properties: {} }

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

function atomicWrite(file: string, content: string, mode = 0o600) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, content, { flag: 'wx', mode })
  renameSync(tmp, file)
}

export function validateManifest(raw: unknown, pluginDir: string): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('插件清单 knomi-plugin.json 必须是 JSON 对象')
  }
  const m = raw as Record<string, unknown>
  if (m.protocolVersion !== PLUGIN_PROTOCOL_VERSION) {
    throw new Error(`不支持的插件协议版本：${String(m.protocolVersion)}（当前宿主支持 ${PLUGIN_PROTOCOL_VERSION}）`)
  }
  if (typeof m.id !== 'string' || !ID_PATTERN.test(m.id)) {
    throw new Error('插件 id 须为 2-48 位小写字母、数字或短横线')
  }
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 80) {
    throw new Error('插件 name 须为 1-80 个字符')
  }
  if (typeof m.version !== 'string' || !m.version.trim() || m.version.length > 40) {
    throw new Error('插件 version 须为非空字符串')
  }
  if (typeof m.description !== 'string' || !m.description.trim() || m.description.length > 500) {
    throw new Error('插件 description 须为 1-500 个字符')
  }
  if (typeof m.entry !== 'string' || !m.entry.trim() || isAbsolute(m.entry) || m.entry.includes('\0')) {
    throw new Error('插件 entry 须为插件目录内的相对路径')
  }
  const canonicalDir = realpathSync(pluginDir)
  const entryFull = resolve(canonicalDir, m.entry)
  if (!inside(canonicalDir, entryFull) || !existsSync(entryFull)) {
    throw new Error(`找不到插件入口文件：${m.entry}`)
  }
  const realEntry = realpathSync(entryFull)
  if (!inside(canonicalDir, realEntry) || lstatSync(entryFull).isDirectory()) {
    throw new Error('插件入口文件必须位于插件目录内的常规文件')
  }

  if (!Array.isArray(m.permissions)) {
    throw new Error('插件 permissions 须为权限字符串数组')
  }
  const permissions: PluginPermission[] = []
  for (const p of m.permissions) {
    if (typeof p !== 'string' || !(PLUGIN_PERMISSIONS as readonly string[]).includes(p)) {
      throw new Error(`不支持的插件权限声明：${String(p)}`)
    }
    if (!permissions.includes(p as PluginPermission)) permissions.push(p as PluginPermission)
  }

  let runtime: PluginManifest['runtime']
  if (m.runtime !== undefined) {
    if (!m.runtime || typeof m.runtime !== 'object' || Array.isArray(m.runtime)) {
      throw new Error('插件 runtime 配置格式错误')
    }
    const rt = m.runtime as Record<string, unknown>
    if (typeof rt.command !== 'string' || !rt.command.trim()) {
      throw new Error('插件 runtime.command 须为非空字符串')
    }
    if (rt.args !== undefined && (!Array.isArray(rt.args) || !rt.args.every((a) => typeof a === 'string'))) {
      throw new Error('插件 runtime.args 须为字符串数组')
    }
    runtime = { command: rt.command.trim(), ...(rt.args ? { args: rt.args as string[] } : {}) }
  }

  let capabilities: PluginManifest['capabilities']
  if (m.capabilities !== undefined) {
    if (!m.capabilities || typeof m.capabilities !== 'object' || Array.isArray(m.capabilities)) {
      throw new Error('插件 capabilities 格式错误')
    }
    const c = m.capabilities as Record<string, unknown>
    const hooks: PluginHookName[] = []
    if (c.hooks !== undefined) {
      if (!Array.isArray(c.hooks)) throw new Error('capabilities.hooks 须为数组')
      for (const h of c.hooks) {
        if (typeof h !== 'string' || !(PLUGIN_HOOKS as readonly string[]).includes(h)) {
          throw new Error(`不支持的生命周期钩子：${String(h)}`)
        }
        hooks.push(h as PluginHookName)
      }
    }
    capabilities = {
      tools: c.tools === true,
      commands: c.commands === true,
      hooks,
      promptContributor: c.promptContributor === true
    }
  }

  let configSchema: PluginConfigSchema = EMPTY_SCHEMA
  if (m.configSchema !== undefined) {
    if (!m.configSchema || typeof m.configSchema !== 'object' || Array.isArray(m.configSchema)) {
      throw new Error('插件 configSchema 格式错误')
    }
    const cs = m.configSchema as Record<string, unknown>
    if (cs.type !== 'object' || !cs.properties || typeof cs.properties !== 'object' || Array.isArray(cs.properties)) {
      throw new Error('插件 configSchema 须为 object 类型且包含 properties')
    }
    const properties: Record<string, PluginConfigField> = {}
    for (const [key, rawField] of Object.entries(cs.properties as Record<string, unknown>)) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) {
        throw new Error(`配置项 ${key} 定义无效`)
      }
      const f = rawField as Record<string, unknown>
      if (!['string', 'integer', 'number', 'boolean', 'array'].includes(String(f.type))) {
        throw new Error(`配置项 ${key} 的类型不受支持：${String(f.type)}`)
      }
      properties[key] = f as unknown as PluginConfigField
    }
    configSchema = {
      type: 'object',
      properties,
      ...(Array.isArray(cs.required) ? { required: cs.required.filter((r): r is string => typeof r === 'string') } : {})
    }
  }

  return {
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    id: m.id,
    name: m.name.trim(),
    version: m.version.trim(),
    description: m.description.trim(),
    author: typeof m.author === 'string' ? m.author.trim() : '',
    entry: m.entry.trim(),
    runtime,
    permissions,
    capabilities,
    configSchema
  }
}

export function normalizeConfig(
  schema: PluginConfigSchema,
  input: Record<string, unknown>,
  previous: Record<string, unknown> = {}
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(schema.properties ?? {})) {
    let raw = key in input ? input[key] : key in previous ? previous[key] : field.default
    if (field.secret && (raw === '' || raw === SECRET_MASK) && typeof previous[key] === 'string' && previous[key]) {
      raw = previous[key]
    }
    if (raw === undefined) {
      if (schema.required?.includes(key)) throw new Error(`缺少必填配置项：${field.title ?? key}`)
      continue
    }
    if (field.type === 'string') {
      if (typeof raw !== 'string') throw new Error(`配置项 ${key} 须为字符串`)
      if (field.enum && !field.enum.includes(raw)) throw new Error(`配置项 ${key} 须为允许值之一：${field.enum.join(', ')}`)
      result[key] = raw
    } else if (field.type === 'boolean') {
      if (typeof raw !== 'boolean') throw new Error(`配置项 ${key} 须为布尔值`)
      result[key] = raw
    } else if (field.type === 'integer' || field.type === 'number') {
      const num = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(num) || (field.type === 'integer' && !Number.isInteger(num))) {
        throw new Error(`配置项 ${key} 须为有效${field.type === 'integer' ? '整数' : '数字'}`)
      }
      if (field.minimum !== undefined && num < field.minimum) throw new Error(`配置项 ${key} 不能小于 ${field.minimum}`)
      if (field.maximum !== undefined && num > field.maximum) throw new Error(`配置项 ${key} 不能大于 ${field.maximum}`)
      result[key] = num
    } else if (field.type === 'array') {
      const list = Array.isArray(raw)
        ? raw
        : typeof raw === 'string'
          ? raw
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean)
          : null
      if (!list || !list.every((item) => typeof item === 'string')) {
        throw new Error(`配置项 ${key} 须为字符串列表`)
      }
      result[key] = list
    }
  }
  return result
}

export function maskConfig(schema: PluginConfigSchema, config: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    const field = schema.properties?.[key]
    masked[key] = field?.secret && typeof value === 'string' && value ? SECRET_MASK : value
  }
  return masked
}

interface LoadedPlugin {
  entry: PluginRegistryEntry
  manifest: PluginManifest
  config: Record<string, unknown>
  process?: PluginProcess
  described?: PluginDescribeResult
  status: 'active' | 'disabled' | 'error'
  lastError?: string
}

export class PluginManager {
  readonly rootDir: string
  readonly installedDir: string
  readonly configDir: string
  readonly registryFile: string
  private loaded = new Map<string, LoadedPlugin>()
  private toolIndex = new Map<string, { pluginId: string; toolName: string; declaration: PluginToolDeclaration }>()
  private ready = false

  constructor(readonly knomiHome: string) {
    this.rootDir = join(knomiHome, 'plugins')
    this.installedDir = join(this.rootDir, 'installed')
    this.configDir = join(this.rootDir, 'configs')
    this.registryFile = join(this.rootDir, 'registry.json')
    mkdirSync(this.installedDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 })
    this.loadStaticRegistry()
  }

  private readRegistry(): PluginRegistryEntry[] {
    if (!existsSync(this.registryFile)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.registryFile, 'utf8'))
      return Array.isArray(parsed) ? (parsed as PluginRegistryEntry[]) : []
    } catch {
      return []
    }
  }

  private writeRegistry(entries: PluginRegistryEntry[]) {
    atomicWrite(this.registryFile, JSON.stringify(entries, null, 2) + '\n', 0o600)
  }

  private configPath(id: string): string {
    return join(this.configDir, id + '.json')
  }

  private readStoredConfig(id: string): Record<string, unknown> {
    const file = this.configPath(id)
    if (!existsSync(file)) return {}
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }

  private saveStoredConfig(id: string, config: Record<string, unknown>) {
    atomicWrite(this.configPath(id), JSON.stringify(config, null, 2) + '\n', 0o600)
  }

  private loadManifestFromDir(dir: string): PluginManifest {
    const manifestPath = join(dir, 'knomi-plugin.json')
    if (!existsSync(manifestPath)) {
      throw new Error(`目录中未找到插件清单 knomi-plugin.json：${dir}`)
    }
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
    return validateManifest(raw, dir)
  }

  private loadStaticRegistry() {
    this.loaded.clear()
    for (const entry of this.readRegistry()) {
      try {
        const manifest = this.loadManifestFromDir(entry.dir)
        const config = normalizeConfig(manifest.configSchema ?? EMPTY_SCHEMA, this.readStoredConfig(entry.id))
        this.loaded.set(entry.id, {
          entry,
          manifest,
          config,
          status: entry.enabled ? 'disabled' : 'disabled'
        })
      } catch (error) {
        const fallbackManifest: PluginManifest = {
          protocolVersion: PLUGIN_PROTOCOL_VERSION,
          id: entry.id,
          name: entry.id,
          version: '0.0.0',
          description: '插件清单加载失败',
          entry: 'index.mjs',
          permissions: [],
          configSchema: EMPTY_SCHEMA
        }
        this.loaded.set(entry.id, {
          entry,
          manifest: fallbackManifest,
          config: {},
          status: 'error',
          lastError: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  private rebuildToolIndex() {
    this.toolIndex.clear()
    for (const item of this.loaded.values()) {
      if (!item.entry.enabled || item.status !== 'active' || !item.described?.tools) continue
      for (const tool of item.described.tools) {
        if (!TOOL_PATTERN.test(tool.name)) continue
        const qualified = qualifyPluginToolName(item.manifest.id, tool.name)
        this.toolIndex.set(qualified, {
          pluginId: item.manifest.id,
          toolName: tool.name,
          declaration: tool
        })
      }
    }
  }

  async ensureStarted(ctx?: PluginHostContext): Promise<void> {
    if (this.ready) return
    for (const item of this.loaded.values()) {
      if (item.entry.enabled && item.status !== 'active') {
        await this.activateLoaded(item, ctx)
      }
    }
    this.ready = true
    this.rebuildToolIndex()
  }

  private async activateLoaded(item: LoadedPlugin, ctx?: PluginHostContext) {
    if (item.process) {
      await item.process.stop()
      item.process = undefined
    }
    try {
      const manifest = this.loadManifestFromDir(item.entry.dir)
      item.manifest = manifest
      item.config = normalizeConfig(manifest.configSchema ?? EMPTY_SCHEMA, this.readStoredConfig(item.entry.id))
      const proc = new PluginProcess(manifest, item.entry.dir)
      await proc.start(item.config, ctx?.language ?? 'zh-CN', ctx?.workspace?.root)
      const described = await proc.describe(ctx)
      item.process = proc
      item.described = described
      item.status = 'active'
      item.lastError = undefined
    } catch (error) {
      item.status = 'error'
      item.lastError = error instanceof Error ? error.message : String(error)
      item.described = undefined
      if (item.process) {
        await item.process.stop().catch(() => undefined)
        item.process = undefined
      }
    }
    this.rebuildToolIndex()
  }

  async reload(ctx?: PluginHostContext): Promise<void> {
    await this.stopAll()
    this.loadStaticRegistry()
    this.ready = false
    await this.ensureStarted(ctx)
  }

  async install(
    sourcePath: string,
    options: { link?: boolean; enable?: boolean; ctx?: PluginHostContext } = {}
  ): Promise<PluginSummary> {
    const resolvedSource = realpathSync(resolve(sourcePath))
    const manifest = this.loadManifestFromDir(resolvedSource)
    const mode: 'copy' | 'link' = options.link ? 'link' : 'copy'
    const targetDir = mode === 'copy' ? join(this.installedDir, manifest.id) : resolvedSource

    const existing = this.loaded.get(manifest.id)
    if (existing?.process) {
      await existing.process.stop()
    }
    if (mode === 'copy') {
      rmSync(targetDir, { recursive: true, force: true })
      cpSync(resolvedSource, targetDir, { recursive: true })
    }

    const defaultConfig = normalizeConfig(
      manifest.configSchema ?? EMPTY_SCHEMA,
      this.readStoredConfig(manifest.id)
    )
    this.saveStoredConfig(manifest.id, defaultConfig)

    const enable = options.enable ?? existing?.entry.enabled ?? true
    const entry: PluginRegistryEntry = {
      id: manifest.id,
      source: resolvedSource,
      mode,
      dir: targetDir,
      enabled: enable,
      installedAt: Date.now()
    }
    const entries = [...this.readRegistry().filter((e) => e.id !== manifest.id), entry]
    this.writeRegistry(entries)

    const loadedItem: LoadedPlugin = {
      entry,
      manifest,
      config: defaultConfig,
      status: 'disabled'
    }
    this.loaded.set(manifest.id, loadedItem)
    if (enable) {
      await this.activateLoaded(loadedItem, options.ctx)
    }
    return this.summaryFor(loadedItem)
  }

  async uninstall(id: string): Promise<void> {
    const item = this.loaded.get(id)
    if (!item) throw new Error(`未找到已安装的插件：${id}`)
    if (item.process) await item.process.stop()
    this.loaded.delete(id)
    this.writeRegistry(this.readRegistry().filter((e) => e.id !== id))
    if (item.entry.mode === 'copy') {
      rmSync(join(this.installedDir, id), { recursive: true, force: true })
    }
    rmSync(this.configPath(id), { force: true })
    this.rebuildToolIndex()
  }

  async setEnabled(id: string, enabled: boolean, ctx?: PluginHostContext): Promise<PluginSummary> {
    const item = this.loaded.get(id)
    if (!item) throw new Error(`未找到已安装的插件：${id}`)
    item.entry = { ...item.entry, enabled }
    this.writeRegistry(this.readRegistry().map((e) => (e.id === id ? item.entry : e)))
    if (enabled) {
      await this.activateLoaded(item, ctx)
    } else {
      if (item.process) {
        await item.process.stop()
        item.process = undefined
      }
      item.status = 'disabled'
      item.lastError = undefined
      this.rebuildToolIndex()
    }
    return this.summaryFor(item)
  }

  async configure(id: string, patch: Record<string, unknown>, ctx?: PluginHostContext): Promise<PluginSummary> {
    const item = this.loaded.get(id)
    if (!item) throw new Error(`未找到已安装的插件：${id}`)
    const next = normalizeConfig(item.manifest.configSchema ?? EMPTY_SCHEMA, patch, item.config)
    item.config = next
    this.saveStoredConfig(id, next)
    if (item.entry.enabled) {
      await this.activateLoaded(item, ctx)
    }
    return this.summaryFor(item)
  }

  getRawConfig(id: string): Record<string, unknown> {
    const item = this.loaded.get(id)
    if (!item) throw new Error(`未找到已安装的插件：${id}`)
    return { ...item.config }
  }

  private summaryFor(item: LoadedPlugin): PluginSummary {
    const schema = item.manifest.configSchema ?? EMPTY_SCHEMA
    const tools = (item.described?.tools ?? []).map((t) => ({
      ...t,
      qualifiedName: qualifyPluginToolName(item.manifest.id, t.name)
    }))
    const commands: PluginCommandDeclaration[] = item.described?.commands ?? []
    return {
      id: item.manifest.id,
      name: item.manifest.name,
      version: item.manifest.version,
      description: item.manifest.description,
      author: item.manifest.author ?? '',
      protocolVersion: item.manifest.protocolVersion,
      source: item.entry.source,
      mode: item.entry.mode,
      dir: item.entry.dir,
      installedAt: item.entry.installedAt,
      enabled: item.entry.enabled,
      status: item.status,
      permissions: item.manifest.permissions,
      hooks: item.manifest.capabilities?.hooks ?? [],
      promptContributor: item.manifest.capabilities?.promptContributor === true,
      tools,
      commands,
      configSchema: schema,
      config: maskConfig(schema, item.config),
      lastError: item.lastError,
      logs: item.process?.recentLogs ?? []
    }
  }

  list(): PluginSummary[] {
    return [...this.loaded.values()]
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))
      .map((item) => this.summaryFor(item))
  }

  inspect(id: string): PluginSummary {
    const item = this.loaded.get(id)
    if (!item) throw new Error(`未找到已安装的插件：${id}`)
    return this.summaryFor(item)
  }

  discoverBundled(searchDirs: string[]): BundledPluginCandidate[] {
    const seen = new Set<string>()
    const results: BundledPluginCandidate[] = []
    for (const base of searchDirs) {
      if (!existsSync(base)) continue
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = join(base, entry.name)
        if (!existsSync(join(dir, 'knomi-plugin.json'))) continue
        try {
          const manifest = this.loadManifestFromDir(dir)
          if (seen.has(manifest.id)) continue
          seen.add(manifest.id)
          results.push({
            id: manifest.id,
            name: manifest.name,
            description: manifest.description,
            version: manifest.version,
            path: realpathSync(dir),
            installed: this.loaded.has(manifest.id)
          })
        } catch {
          // skip invalid directories
        }
      }
    }
    return results.sort((a, b) => a.id.localeCompare(b.id))
  }

  async activeToolDefinitions(ctx?: PluginHostContext): Promise<ToolDefinition[]> {
    await this.ensureStarted(ctx)
    const defs: ToolDefinition[] = []
    for (const [qualifiedName, entry] of this.toolIndex) {
      defs.push({
        type: 'function',
        function: {
          name: qualifiedName,
          description: `[Plugin:${entry.pluginId}] ${entry.declaration.description}`,
          parameters: entry.declaration.parameters
        }
      })
    }
    return defs
  }

  hasTool(qualifiedName: string): boolean {
    return this.toolIndex.has(qualifiedName)
  }

  async promptFragments(ctx?: PluginHostContext): Promise<string[]> {
    await this.ensureStarted(ctx)
    const out: string[] = []
    for (const item of this.loaded.values()) {
      if (!item.entry.enabled || item.status !== 'active' || !item.process) continue
      if (!item.manifest.capabilities?.promptContributor) continue
      try {
        const described = await item.process.describe(ctx)
        item.described = described
        if (described.promptFragment?.trim()) {
          out.push(`[Plugin ${item.manifest.id}] ${described.promptFragment.trim()}`)
        }
      } catch (error) {
        item.lastError = error instanceof Error ? error.message : String(error)
      }
    }
    this.rebuildToolIndex()
    return out
  }

  async invokeTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    ctx?: PluginHostContext
  ): Promise<string> {
    await this.ensureStarted(ctx)
    const hit = this.toolIndex.get(qualifiedName)
    if (!hit) throw new Error(`未知插件工具：${qualifiedName}`)
    const item = this.loaded.get(hit.pluginId)
    if (!item?.process || !item.entry.enabled || item.status !== 'active') {
      throw new Error(`插件 ${hit.pluginId} 当前未启用`)
    }
    const res = await item.process.invokeTool(hit.toolName, args, ctx)
    return res.output
  }

  async runCommand(
    id: string,
    target: string,
    args: Record<string, unknown> = {},
    ctx?: PluginHostContext,
    kind: 'command' | 'tool' = 'command'
  ): Promise<PluginRunResult> {
    await this.ensureStarted(ctx)
    const item = this.loaded.get(id)
    if (!item) throw new Error(`未找到已安装的插件：${id}`)
    if (!item.entry.enabled || !item.process || item.status !== 'active') {
      throw new Error(`插件 ${id} 未启用，请先启用后再运行`)
    }
    const started = Date.now()
    const res =
      kind === 'tool'
        ? await item.process.invokeTool(target, args, ctx)
        : await item.process.runCommand(target, args, ctx)
    return {
      ok: true,
      pluginId: id,
      target,
      kind,
      output: res.output,
      data: res.data,
      durationMs: Date.now() - started
    }
  }

  async runHook(
    hook: PluginHookName,
    payload: Omit<PluginHookPayload, 'hook'>,
    ctx?: PluginHostContext
  ): Promise<{ blocked?: { pluginId: string; reason: string }; notes: string[]; promptAdditions: string[] }> {
    await this.ensureStarted(ctx)
    const requiredPerm: PluginPermission =
      hook === 'beforeToolCall'
        ? 'hooks:beforeToolCall'
        : hook === 'afterToolCall'
          ? 'hooks:afterToolCall'
          : 'hooks:turn'
    const notes: string[] = []
    const promptAdditions: string[] = []
    for (const item of this.loaded.values()) {
      if (!item.entry.enabled || item.status !== 'active' || !item.process) continue
      const declaredHooks = item.manifest.capabilities?.hooks ?? []
      if (!declaredHooks.includes(hook)) continue
      if (!item.manifest.permissions.includes(requiredPerm)) continue
      try {
        const res = await item.process.hook({ hook, ...payload }, ctx)
        if (res.note) notes.push(`[${item.manifest.id}] ${res.note}`)
        if (res.promptAddition) promptAdditions.push(`[${item.manifest.id}] ${res.promptAddition}`)
        if (res.decision === 'block') {
          return {
            blocked: {
              pluginId: item.manifest.id,
              reason: res.reason || '被插件安全策略阻止'
            },
            notes,
            promptAdditions
          }
        }
      } catch (error) {
        item.lastError = error instanceof Error ? error.message : String(error)
        notes.push(`[${item.manifest.id}] Hook ${hook} 错误：${item.lastError}`)
      }
    }
    return { notes, promptAdditions }
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled(
      [...this.loaded.values()].map(async (item) => {
        if (item.process) {
          await item.process.stop()
          item.process = undefined
        }
      })
    )
    this.ready = false
  }
}
