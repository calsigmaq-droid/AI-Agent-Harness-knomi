import type { Approval } from './types.js'
import type { Language } from './preferences.js'
import type { Workspace } from './workspace.js'
import type { ProjectLibrary } from './library.js'

export const PLUGIN_PROTOCOL_VERSION = '1.0' as const
export const SECRET_MASK = '••••••••'

export const PLUGIN_PERMISSIONS = [
  'workspace:read',
  'workspace:write',
  'library:read',
  'library:write',
  'exec:git',
  'hooks:beforeToolCall',
  'hooks:afterToolCall',
  'hooks:turn'
] as const

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number]

export const PLUGIN_HOOKS = [
  'beforeTurn',
  'beforeToolCall',
  'afterToolCall',
  'afterTurn'
] as const

export type PluginHookName = (typeof PLUGIN_HOOKS)[number]

export interface PluginConfigField {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array'
  title?: string
  description?: string
  default?: unknown
  enum?: string[]
  minimum?: number
  maximum?: number
  secret?: boolean
  items?: { type: 'string' }
}

export interface PluginConfigSchema {
  type: 'object'
  properties: Record<string, PluginConfigField>
  required?: string[]
}

export interface PluginCapabilities {
  tools?: boolean
  commands?: boolean
  hooks?: PluginHookName[]
  promptContributor?: boolean
}

export interface PluginRuntimeSpec {
  command: string
  args?: string[]
}

export interface PluginManifest {
  protocolVersion: typeof PLUGIN_PROTOCOL_VERSION
  id: string
  name: string
  version: string
  description: string
  author?: string
  entry: string
  runtime?: PluginRuntimeSpec
  permissions: PluginPermission[]
  capabilities?: PluginCapabilities
  configSchema?: PluginConfigSchema
}

export interface PluginToolDeclaration {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface PluginCommandDeclaration {
  name: string
  title?: string
  description: string
  parameters?: Record<string, unknown>
  requiresWorkspace?: boolean
}

export interface PluginDescribeResult {
  tools?: PluginToolDeclaration[]
  commands?: PluginCommandDeclaration[]
  promptFragment?: string
}

export interface PluginHookPayload {
  hook: PluginHookName
  prompt?: string
  tool?: string
  args?: Record<string, unknown>
  output?: string
  failed?: boolean
  answer?: string
  workspace?: string
}

export interface PluginHookResult {
  decision?: 'allow' | 'block'
  reason?: string
  note?: string
  promptAddition?: string
}

export interface PluginRunResult {
  ok: boolean
  pluginId: string
  target: string
  kind: 'command' | 'tool'
  output: string
  data?: unknown
  durationMs: number
}

export interface PluginRegistryEntry {
  id: string
  source: string
  mode: 'copy' | 'link'
  dir: string
  enabled: boolean
  installedAt: number
}

export interface PluginSummary {
  id: string
  name: string
  version: string
  description: string
  author: string
  protocolVersion: string
  source: string
  mode: 'copy' | 'link'
  dir: string
  installedAt: number
  enabled: boolean
  status: 'active' | 'disabled' | 'error'
  permissions: PluginPermission[]
  hooks: PluginHookName[]
  promptContributor: boolean
  tools: (PluginToolDeclaration & { qualifiedName: string })[]
  commands: PluginCommandDeclaration[]
  configSchema: PluginConfigSchema
  config: Record<string, unknown>
  lastError?: string
  logs: string[]
}

export interface BundledPluginCandidate {
  id: string
  name: string
  description: string
  version: string
  path: string
  installed: boolean
}

export interface PluginHostContext {
  workspace?: Workspace
  library?: ProjectLibrary
  approve?: Approval
  signal?: AbortSignal
  language?: Language
}

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: string | number
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0'
  id: string | number
  result: unknown
}

export interface JsonRpcFailure {
  jsonrpc: '2.0'
  id: string | number
  error: { code: number; message: string; data?: unknown }
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure

export function qualifyPluginToolName(pluginId: string, toolName: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9_]/g, '_')
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, '_')
  return `plugin__${safePlugin}__${safeTool}`
}
