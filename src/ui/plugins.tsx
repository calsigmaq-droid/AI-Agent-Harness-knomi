import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Check,
  Info,
  Pause,
  Play,
  Plug,
  RefreshCw,
  Settings2,
  Terminal,
  Trash2,
  Upload
} from 'lucide-react'
import type { Snapshot } from '../bridge.js'
import type { PluginConfigField, PluginRunResult, PluginSummary } from '../plugin-types.js'
import { IconButton, Modal, leaf } from './controls.js'
import type { Action } from './controls.js'
import { useText } from './language.js'

function statusLabel(status: PluginSummary['status']): string {
  if (status === 'active') return '已启用'
  if (status === 'error') return '加载失败'
  return '已停用'
}

function ConfigModal({
  plugin,
  act,
  close
}: {
  plugin: PluginSummary
  act: Action
  close: () => void
}) {
  const ui = useText()
  const entries = Object.entries(plugin.configSchema.properties ?? {})
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {}
    for (const [key, field] of entries) {
      const current = key in plugin.config ? plugin.config[key] : field.default
      init[key] =
        field.type === 'array' && Array.isArray(current)
          ? current.join('\n')
          : current ?? (field.type === 'boolean' ? false : '')
    }
    return init
  })
  const [saving, setSaving] = useState(false)

  const setField = (key: string, value: unknown) => setValues((prev) => ({ ...prev, [key]: value }))

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    const payload: Record<string, unknown> = {}
    for (const [key, field] of entries) {
      const raw = values[key]
      if (field.type === 'boolean') payload[key] = Boolean(raw)
      else if (field.type === 'integer' || field.type === 'number') payload[key] = Number(raw)
      else if (field.type === 'array') {
        payload[key] = String(raw ?? '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      } else {
        payload[key] = String(raw ?? '')
      }
    }
    const ok = await act({ type: 'configurePlugin', id: plugin.id, config: payload })
    setSaving(false)
    if (ok) close()
  }

  function renderInput(key: string, field: PluginConfigField) {
    const val = values[key]
    if (field.type === 'boolean') {
      return (
        <label key={key} className="plugin-switch-row">
          <span>
            <b>{field.title ?? key}</b>
            {field.description && <small className="muted">{field.description}</small>}
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={Boolean(val)}
            onChange={(e) => setField(key, e.target.checked)}
          />
        </label>
      )
    }
    if (field.type === 'string' && field.enum?.length) {
      return (
        <label key={key}>
          <span>{field.title ?? key}</span>
          {field.description && <small className="muted">{field.description}</small>}
          <select value={String(val ?? '')} onChange={(e) => setField(key, e.target.value)}>
            {field.enum.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </label>
      )
    }
    if (field.type === 'integer' || field.type === 'number') {
      return (
        <label key={key}>
          <span>{field.title ?? key}</span>
          {field.description && <small className="muted">{field.description}</small>}
          <input
            type="number"
            min={field.minimum}
            max={field.maximum}
            step={field.type === 'integer' ? 1 : 'any'}
            value={String(val ?? '')}
            onChange={(e) => setField(key, e.target.value)}
          />
        </label>
      )
    }
    if (field.type === 'array') {
      return (
        <label key={key}>
          <span>{field.title ?? key}</span>
          {field.description && <small className="muted">{field.description}</small>}
          <textarea
            rows={4}
            placeholder={ui('每行一条规则')}
            value={String(val ?? '')}
            onChange={(e) => setField(key, e.target.value)}
          />
        </label>
      )
    }
    return (
      <label key={key}>
        <span>{field.title ?? key}</span>
        {field.description && <small className="muted">{field.description}</small>}
        <input
          type={field.secret ? 'password' : 'text'}
          value={String(val ?? '')}
          onChange={(e) => setField(key, e.target.value)}
        />
      </label>
    )
  }

  return (
    <Modal title={ui('配置插件') + ' · ' + plugin.name} close={close}>
      <form onSubmit={(e) => void submit(e)}>
        {entries.length === 0 ? (
          <p className="muted">{ui('此插件无需额外配置项。')}</p>
        ) : (
          entries.map(([key, field]) => renderInput(key, field))
        )}
        <footer>
          <button type="button" className="secondary" onClick={close}>
            {ui('取消')}
          </button>
          <button type="submit" className="primary" disabled={saving}>
            <Check />
            {ui('保存配置')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function RunModal({
  plugin,
  workspace,
  close
}: {
  plugin: PluginSummary
  workspace: string
  close: () => void
}) {
  const ui = useText()
  const targets = [
    ...plugin.commands.map((c) => ({
      key: 'command:' + c.name,
      kind: 'command' as const,
      name: c.name,
      label: (c.title ? `${c.title} (${c.name})` : c.name) + ' · Command',
      description: c.description
    })),
    ...plugin.tools.map((t) => ({
      key: 'tool:' + t.name,
      kind: 'tool' as const,
      name: t.name,
      label: `${t.name} · Tool`,
      description: t.description
    }))
  ]
  const [selectedKey, setSelectedKey] = useState(targets[0]?.key ?? '')
  const [rawArgs, setRawArgs] = useState('{}')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<PluginRunResult>()
  const activeTarget = targets.find((t) => t.key === selectedKey)

  async function execute(e: React.FormEvent) {
    e.preventDefault()
    if (!activeTarget) return
    setError('')
    setResult(undefined)
    let parsed: Record<string, unknown> = {}
    try {
      const trimmed = rawArgs.trim()
      if (trimmed) {
        const obj = JSON.parse(trimmed)
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          throw new Error(ui('参数必须是 JSON 对象'))
        }
        parsed = obj as Record<string, unknown>
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    setRunning(true)
    try {
      const res = await window.knomi.runPlugin(plugin.id, activeTarget.name, parsed, activeTarget.kind)
      setResult(res)
    } catch (err) {
      setError((err as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''))
    } finally {
      setRunning(false)
    }
  }

  return (
    <Modal title={ui('运行插件') + ' · ' + plugin.name} close={close}>
      <form onSubmit={(e) => void execute(e)}>
        <p className="muted">
          {ui('当前工作区')} · {workspace ? leaf(workspace) : ui('未选择工作区')}
        </p>
        {targets.length === 0 ? (
          <p className="muted">{ui('此插件未暴露可直接运行的命令或工具。')}</p>
        ) : (
          <>
            <label>
              {ui('运行目标')}
              <select value={selectedKey} onChange={(e) => setSelectedKey(e.target.value)}>
                {targets.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            {activeTarget && <p className="muted">{activeTarget.description}</p>}
            <label>
              {ui('JSON 参数')}
              <textarea
                rows={4}
                value={rawArgs}
                onChange={(e) => setRawArgs(e.target.value)}
                placeholder="{}"
              />
            </label>
            <footer>
              <button type="button" className="secondary" onClick={close}>
                {ui('关闭')}
              </button>
              <button type="submit" className="primary" disabled={running}>
                <Play />
                {running ? ui('运行中…') : ui('立即运行')}
              </button>
            </footer>
          </>
        )}
      </form>
      {error && <p className="panel-notice danger-text">{error}</p>}
      {result && (
        <div className="plugin-output">
          <div className="spread">
            <b>{ui('执行结果')}</b>
            <small className="muted">{result.durationMs} ms</small>
          </div>
          <div className="prose">
            <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]}>
              {result.output}
            </ReactMarkdown>
          </div>
        </div>
      )}
    </Modal>
  )
}

function InspectModal({ plugin, close }: { plugin: PluginSummary; close: () => void }) {
  const ui = useText()
  return (
    <Modal title={plugin.name + ' · v' + plugin.version} close={close}>
      <div className="plugin-inspect">
        <p>{plugin.description}</p>
        <p className="muted">
          ID: <code>{plugin.id}</code> · {ui('协议')} v{plugin.protocolVersion} · {plugin.mode}
        </p>
        <p className="path">
          {ui('安装路径')}：<code>{plugin.dir}</code>
        </p>
        {plugin.lastError && <p className="panel-notice danger-text">{plugin.lastError}</p>}
        <h4>{ui('权限声明')}</h4>
        <div className="plugin-tags">
          {plugin.permissions.length ? (
            plugin.permissions.map((perm) => <code key={perm}>{perm}</code>)
          ) : (
            <span className="muted">{ui('无特殊权限')}</span>
          )}
        </div>
        <h4>{ui('注册工具')} ({plugin.tools.length})</h4>
        {plugin.tools.length ? (
          <ul className="plugin-meta-list">
            {plugin.tools.map((t) => (
              <li key={t.qualifiedName}>
                <code>{t.qualifiedName}</code> — {t.description}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{ui('无')}</p>
        )}
        <h4>{ui('快捷命令')} ({plugin.commands.length})</h4>
        {plugin.commands.length ? (
          <ul className="plugin-meta-list">
            {plugin.commands.map((c) => (
              <li key={c.name}>
                <code>/plugin {plugin.id} {c.name}</code> — {c.description}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{ui('无')}</p>
        )}
        <h4>{ui('生命周期钩子')}</h4>
        <div className="plugin-tags">
          {plugin.hooks.length ? (
            plugin.hooks.map((h) => <code key={h}>{h}</code>)
          ) : (
            <span className="muted">{ui('无')}</span>
          )}
        </div>
        {plugin.logs.length > 0 && (
          <>
            <h4>{ui('最近日志')}</h4>
            <pre className="diff">{plugin.logs.join('\n')}</pre>
          </>
        )}
      </div>
    </Modal>
  )
}

export function PluginsPage({ state, act }: { state: Snapshot; act: Action }) {
  const ui = useText()
  const [inspecting, setInspecting] = useState<string>()
  const [configuring, setConfiguring] = useState<string>()
  const [running, setRunning] = useState<string>()
  const activeCount = state.plugins.filter((p) => p.status === 'active').length
  const toolCount = state.plugins.reduce((sum, p) => sum + (p.status === 'active' ? p.tools.length : 0), 0)
  const inspectTarget = state.plugins.find((p) => p.id === inspecting)
  const configTarget = state.plugins.find((p) => p.id === configuring)
  const runTarget = state.plugins.find((p) => p.id === running)
  const availableBundled = state.bundledPlugins.filter((b) => !b.installed)

  return (
    <section className="manage-page">
      <header className="spread page-heading">
        <h1>{ui('插件')}</h1>
        <div className="button-row">
          <button className="secondary" onClick={() => void act({ type: 'reloadPlugins' })}>
            <RefreshCw />
            {ui('刷新')}
          </button>
          <button className="primary" onClick={() => void act({ type: 'installPlugin' })}>
            <Upload />
            {ui('安装本地插件')}
          </button>
        </div>
      </header>
      <div className="page-tabs">
        <span>
          {ui('已安装')} <b>{state.plugins.length}</b> · {ui('已启用')} <b>{activeCount}</b> · {ui('扩展工具')}{' '}
          <b>{toolCount}</b>
        </span>
      </div>

      {availableBundled.length > 0 && (
        <div className="bundled-strip">
          <div className="spread">
            <b>{ui('仓库内置示例插件（可一键按协议安装）')}</b>
          </div>
          <div className="bundled-list">
            {availableBundled.map((item) => (
              <div key={item.id} className="bundled-item">
                <div>
                  <b>{item.name}</b> <small className="muted">v{item.version}</small>
                  <p className="muted">{item.description}</p>
                </div>
                <button
                  className="secondary"
                  onClick={() => void act({ type: 'installPlugin', path: item.path })}
                >
                  <Plug />
                  {ui('安装')}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {!state.plugins.length ? (
        <div className="page-empty">
          <Plug />
          <h3>{ui('尚未安装插件')}</h3>
          <p>{ui('点击右上角「安装本地插件」选择包含 knomi-plugin.json 的目录，或安装上方示例插件。')}</p>
        </div>
      ) : (
        <div className="skill-grid">
          {state.plugins.map((p) => (
            <article className="skill-card plugin-card" key={p.id}>
              <div className="spread">
                <span className="feature-icon">
                  <Plug />
                </span>
                <span className={'plugin-badge ' + p.status}>{ui(statusLabel(p.status))}</span>
              </div>
              <button className="title-button" onClick={() => setInspecting(p.id)}>
                {p.name}
              </button>
              <small>
                {p.id} · v{p.version}
              </small>
              <p>{p.description}</p>
              <div className="plugin-tags">
                {p.tools.length > 0 && <code>Tools {p.tools.length}</code>}
                {p.commands.length > 0 && <code>Commands {p.commands.length}</code>}
                {p.hooks.length > 0 && <code>Hooks {p.hooks.length}</code>}
                {p.promptContributor && <code>Prompt</code>}
              </div>
              {p.lastError && <small className="danger-text">{p.lastError}</small>}
              <footer>
                <IconButton
                  label={p.enabled ? ui('停用插件') : ui('启用插件')}
                  onClick={() => void act({ type: 'togglePlugin', id: p.id, enabled: !p.enabled })}
                >
                  {p.enabled ? <Pause /> : <Check />}
                </IconButton>
                <IconButton label={ui('查看详情')} onClick={() => setInspecting(p.id)}>
                  <Info />
                </IconButton>
                <IconButton label={ui('配置插件')} onClick={() => setConfiguring(p.id)}>
                  <Settings2 />
                </IconButton>
                <IconButton
                  label={ui('卸载插件')}
                  onClick={() => void act({ type: 'uninstallPlugin', id: p.id })}
                >
                  <Trash2 />
                </IconButton>
                <div className="spacer" />
                <button
                  className="secondary"
                  disabled={p.status !== 'active' || (p.commands.length === 0 && p.tools.length === 0)}
                  onClick={() => setRunning(p.id)}
                >
                  <Terminal />
                  {ui('运行')}
                </button>
              </footer>
            </article>
          ))}
        </div>
      )}

      {inspectTarget && <InspectModal plugin={inspectTarget} close={() => setInspecting(undefined)} />}
      {configTarget && <ConfigModal plugin={configTarget} act={act} close={() => setConfiguring(undefined)} />}
      {runTarget && (
        <RunModal plugin={runTarget} workspace={state.workspace} close={() => setRunning(undefined)} />
      )}
    </section>
  )
}
