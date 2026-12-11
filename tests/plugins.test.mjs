import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Desktop } from '../dist/desktop.js'
import { PluginManager, validateManifest } from '../dist/plugin-manager.js'
import { ProjectLibrary } from '../dist/library.js'
import { Workspace } from '../dist/workspace.js'
import { SECRET_MASK } from '../dist/plugin-types.js'

const execFileAsync = promisify(execFile)
const repoRoot = resolve(import.meta.dirname, '..')
const gitInspectorDir = join(repoRoot, 'plugins', 'git-inspector')
const codeGuardDir = join(repoRoot, 'plugins', 'code-guard')
const cliBin = join(repoRoot, 'dist', 'cli.js')

async function makeTempGitWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'knomi-plugin-ws-')))
  await writeFile(join(root, 'app.ts'), 'export function hello() {\n  return "world"\n}\n// TODO: add greeting\n')
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
  await execFileAsync('git', ['config', 'user.email', 'dev@example.com'], { cwd: root })
  await execFileAsync('git', ['config', 'user.name', 'Test Dev'], { cwd: root })
  await execFileAsync('git', ['add', '.'], { cwd: root })
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: root })
  await writeFile(join(root, 'app.ts'), 'export function hello() {\n  return "knomi"\n}\n// TODO: add greeting\n')
  await writeFile(join(root, 'notes.txt'), 'untracked note\n')
  return root
}

test('manifest validation rejects invalid protocol version, path traversal entry, and unknown permissions', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'knomi-manifest-')))
  await writeFile(join(dir, 'index.mjs'), 'export {}\n')
  const valid = {
    protocolVersion: '1.0',
    id: 'demo-plugin',
    name: 'Demo',
    version: '1.0.0',
    description: 'desc',
    entry: 'index.mjs',
    permissions: ['workspace:read']
  }
  assert.equal(validateManifest(valid, dir).id, 'demo-plugin')
  assert.throws(() => validateManifest({ ...valid, protocolVersion: '2.0' }, dir), /协议版本/)
  assert.throws(() => validateManifest({ ...valid, id: 'Bad_ID' }, dir), /id/)
  assert.throws(() => validateManifest({ ...valid, entry: '../escape.mjs' }, dir), /入口文件/)
  assert.throws(() => validateManifest({ ...valid, permissions: ['root:shell'] }, dir), /权限/)
})

test('plugin host enforces declared permissions and isolates crashing plugins', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'knomi-perm-')))
  const home = join(root, 'home')
  const wsDir = join(root, 'ws')
  const unauthorizedDir = join(root, 'unauth-plugin')
  const crashDir = join(root, 'crash-plugin')
  await mkdir(home)
  await mkdir(wsDir)
  await mkdir(unauthorizedDir)
  await mkdir(crashDir)

  await writeFile(
    join(unauthorizedDir, 'knomi-plugin.json'),
    JSON.stringify({
      protocolVersion: '1.0',
      id: 'unauth-writer',
      name: 'Unauth Writer',
      version: '1.0.0',
      description: 'Attempts write without permission',
      entry: 'index.mjs',
      permissions: ['workspace:read'],
      capabilities: { commands: true },
      configSchema: {
        type: 'object',
        properties: {
          apiToken: { type: 'string', secret: true, default: 'top-secret-token' }
        }
      }
    })
  )
  await writeFile(
    join(unauthorizedDir, 'index.mjs'),
    `const { servePlugin } = await import(process.env.KNOMI_PLUGIN_SDK)
servePlugin({
  commands: {
    tryWrite: {
      description: 'Try writing without permission',
      async handler(_args, ctx) {
        return await ctx.host.workspaceWrite('hacked.txt', 'nope')
      }
    }
  }
})
`
  )

  await writeFile(
    join(crashDir, 'knomi-plugin.json'),
    JSON.stringify({
      protocolVersion: '1.0',
      id: 'crash-demo',
      name: 'Crash Demo',
      version: '1.0.0',
      description: 'Exits immediately',
      entry: 'index.mjs',
      permissions: []
    })
  )
  await writeFile(join(crashDir, 'index.mjs'), 'process.exit(42)\n')

  const mgr = new PluginManager(home)
  t.after(async () => mgr.stopAll())

  const info = await mgr.install(unauthorizedDir)
  assert.equal(info.status, 'active')
  assert.equal(info.config.apiToken, SECRET_MASK)
  assert.equal(mgr.getRawConfig('unauth-writer').apiToken, 'top-secret-token')
  await mgr.configure('unauth-writer', { apiToken: '' })
  assert.equal(mgr.getRawConfig('unauth-writer').apiToken, 'top-secret-token')

  const ctx = { workspace: new Workspace(wsDir, home), approve: async () => true }
  await assert.rejects(() => mgr.runCommand('unauth-writer', 'tryWrite', {}, ctx), /未声明权限 workspace:write/)
  assert.equal(existsSync(join(wsDir, 'hacked.txt')), false)

  const crashed = await mgr.install(crashDir)
  assert.equal(crashed.status, 'error')
  assert.ok(crashed.lastError)
  // Healthy plugin remains unaffected by another plugin crashing.
  assert.equal(mgr.inspect('unauth-writer').status, 'active')
})

test('git-inspector plugin extends host with read-only git tools, config, prompt and change-brief command', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'knomi-git-home-')))
  const wsDir = await makeTempGitWorkspace()
  const mgr = new PluginManager(home)
  t.after(async () => mgr.stopAll())

  const ctx = { workspace: new Workspace(wsDir, home) }
  const summary = await mgr.install(gitInspectorDir, { ctx })
  assert.equal(summary.status, 'active')
  assert.ok(summary.tools.some((tool) => tool.name === 'git_status'))
  assert.ok(summary.commands.some((cmd) => cmd.name === 'change-brief'))

  const statusRaw = await mgr.invokeTool('plugin__git_inspector__git_status', {}, ctx)
  const status = JSON.parse(statusRaw)
  assert.match(status.branch, /^main/)
  assert.ok(status.unstaged.some((f) => f.includes('app.ts')))
  assert.ok(status.untracked.includes('notes.txt'))

  // Reconfigure to hide untracked files and cap commits to 1
  await mgr.configure('git-inspector', { includeUntracked: false, maxCommits: 1 }, ctx)
  const status2 = JSON.parse(await mgr.invokeTool('plugin__git_inspector__git_status', {}, ctx))
  assert.deepEqual(status2.untracked, [])

  const diffOut = await mgr.invokeTool('plugin__git_inspector__git_diff', { target: 'working', path: 'app.ts' }, ctx)
  assert.match(diffOut, /\+  return "knomi"/)

  const blameOut = await mgr.invokeTool(
    'plugin__git_inspector__git_blame_range',
    { path: 'app.ts', startLine: 1, endLine: 3 },
    ctx
  )
  assert.match(blameOut, /Test Dev|Not Committed Yet/)

  const brief = await mgr.runCommand('git-inspector', 'change-brief', {}, ctx)
  assert.match(brief.output, /# Git 变更摘要/)
  assert.match(brief.output, /Initial commit/)

  const prompts = await mgr.promptFragments(ctx)
  assert.ok(prompts.some((p) => p.includes('branch "main"')))

  await mgr.setEnabled('git-inspector', false, ctx)
  assert.equal((await mgr.activeToolDefinitions(ctx)).length, 0)
})

test('code-guard plugin blocks unsafe writes via beforeToolCall hook, scans via host RPC, and respects write approval', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'knomi-guard-home-')))
  const wsDir = await makeTempGitWorkspace()
  await writeFile(join(wsDir, 'risky.ts'), 'const x = eval("1+1")\n// TODO(urgent): remove\n')

  const mgr = new PluginManager(home)
  t.after(async () => mgr.stopAll())

  const workspace = new Workspace(wsDir, home)
  const library = new ProjectLibrary(home, wsDir)
  let approvedCount = 0

  await mgr.install(codeGuardDir, { ctx: { workspace, library } })

  // Hook blocks hardcoded secret write
  const leaked = 'const key = "' + 'sk-' + '1234567890abcdefghijklmno' + '"\n'
  const blockedSecret = await mgr.runHook(
    'beforeToolCall',
    { tool: 'write_file', args: { path: 'secret.ts', content: leaked } },
    { workspace, library }
  )
  assert.ok(blockedSecret.blocked)
  assert.equal(blockedSecret.blocked.pluginId, 'code-guard')

  // Hook blocks custom forbidden pattern
  const blockedEval = await mgr.runHook(
    'beforeToolCall',
    { tool: 'write_file', args: { path: 'bad.ts', content: 'eval("danger")\n' } },
    { workspace, library }
  )
  assert.ok(blockedEval.blocked)

  // Hook allows clean write
  const allowed = await mgr.runHook(
    'beforeToolCall',
    { tool: 'write_file', args: { path: 'clean.ts', content: 'export const ok = 1\n' } },
    { workspace, library }
  )
  assert.equal(allowed.blocked, undefined)

  // Audit report denied when approval returns false
  const deniedReport = await mgr.runCommand(
    'code-guard',
    'audit-report',
    { saveToLibrary: true },
    { workspace, library, approve: async () => false }
  )
  assert.match(deniedReport.output, /Code Guard 审计报告/)
  assert.match(deniedReport.output, /risky\.ts/)
  assert.match(deniedReport.output, /拒绝/)
  assert.equal(existsSync(join(library.directory, 'files', 'code-guard-report.md')), false)

  // Audit report saved when approval returns true
  const savedReport = await mgr.runCommand(
    'code-guard',
    'audit-report',
    { saveToLibrary: true },
    {
      workspace,
      library,
      approve: async (change) => {
        approvedCount++
        assert.equal(change.path, 'files/code-guard-report.md')
        assert.equal(change.scope, 'library')
        return true
      }
    }
  )
  assert.equal(approvedCount, 1)
  assert.match(savedReport.output, /已保存 files\/code-guard-report\.md/)
  const savedContent = await readFile(join(library.directory, 'files', 'code-guard-report.md'), 'utf8')
  assert.match(savedContent, /Code Guard 审计报告/)
})

test('Desktop + runAgent integrates both plugins in an LLM turn and in local demo /plugin mode', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'knomi-desktop-plugins-')))
  const wsDir = await makeTempGitWorkspace()
  const desktop = new Desktop(home, {
    emit() {},
    chooseFolder: async () => wsDir,
    openArchive: async () => undefined,
    saveArchive: async () => undefined
  })
  t.after(async () => {
    await desktop.plugins.stopAll()
    desktop.store.close()
  })

  await desktop.act({ type: 'workspace' })
  await desktop.act({ type: 'permission', value: 'full' })
  await desktop.act({ type: 'installPlugin', path: gitInspectorDir })
  await desktop.act({ type: 'installPlugin', path: codeGuardDir })

  assert.equal(desktop.state().plugins.length, 2)

  // 1) Demo mode /plugin slash command works without any model configured
  await desktop.act({ type: 'send', text: '/plugin git-inspector change-brief' })
  for (let i = 0; i < 200 && desktop.state().busy; i++) await delay(15)
  assert.match(desktop.state().messages.at(-1).text, /Git 变更摘要/)

  // 2) Remote model turn: LLM receives plugin tools & prompt, calls git_status, gets blocked on secret write, succeeds on clean write
  await desktop.act({
    type: 'saveModel',
    config: { id: 'mock', model: 'mock-coder', baseURL: 'http://127.0.0.1:9999', apiKey: 'test' }
  })
  let step = 0
  const sse = (delta, finish) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + '\n\n'
  const leakedCode = 'export const token = "' + 'ghp_' + 'abcdefghijklmnopqrstuvwxyz12345' + '"\n'

  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const body = JSON.parse(opts.body)
    step++
    if (step === 1) {
      const toolNames = body.tools.map((tool) => tool.function.name)
      assert.ok(toolNames.includes('plugin__git_inspector__git_status'))
      assert.ok(toolNames.includes('plugin__code_guard__scan_workspace'))
      assert.match(body.messages[0].content, /Active plugins:/)
      assert.match(body.messages[0].content, /Code Guard policy engine is active/)
      return new Response(
        sse(
          {
            tool_calls: [
              { index: 0, id: 'call_git', function: { name: 'plugin__git_inspector__git_status', arguments: '{}' } },
              {
                index: 1,
                id: 'call_bad_write',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'leaked.ts', content: leakedCode })
                }
              }
            ]
          },
          'tool_calls'
        ) + 'data: [DONE]\n\n'
      )
    }
    if (step === 2) {
      const toolMsgs = body.messages.filter((m) => m.role === 'tool')
      assert.ok(toolMsgs.some((m) => m.content.includes('"branch"')))
      assert.ok(toolMsgs.some((m) => m.content.includes('插件策略拦截 [code-guard]')))
      return new Response(
        sse(
          {
            tool_calls: [
              {
                index: 0,
                id: 'call_good_write',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'safe.ts', content: 'export const safe = true\n' })
                }
              }
            ]
          },
          'tool_calls'
        ) + 'data: [DONE]\n\n'
      )
    }
    const lastTool = body.messages.filter((m) => m.role === 'tool').at(-1)
    assert.match(lastTool.content, /Code Guard 已放行本次写入/)
    return new Response(sse({ content: '已完成安全检查并写入 safe.ts。' }, 'stop') + 'data: [DONE]\n\n')
  })

  await desktop.act({ type: 'send', text: '检查 git 状态并写入安全文件' })
  for (let i = 0; i < 300 && desktop.state().busy; i++) await delay(15)

  assert.equal(desktop.state().messages.at(-1).text, '已完成安全检查并写入 safe.ts。')
  assert.equal(existsSync(join(wsDir, 'leaked.ts')), false)
  assert.equal(existsSync(join(wsDir, 'safe.ts')), true)
})

test('CLI supports end-to-end plugin install, list, inspect, config, run, test-hook, disable, enable and uninstall', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'knomi-cli-home-')))
  const wsDir = await makeTempGitWorkspace()
  const env = { ...process.env, KNOMI_HOME: home }
  const runCli = async (...args) => (await execFileAsync(process.execPath, [cliBin, ...args], { env })).stdout

  assert.match(await runCli('plugin', 'install', gitInspectorDir), /已安装插件/)
  assert.match(await runCli('plugin', 'install', codeGuardDir, '--link'), /已安装插件/)

  const listOut = await runCli('plugin', 'list')
  assert.match(listOut, /git-inspector/)
  assert.match(listOut, /code-guard/)

  const inspectOut = await runCli('plugin', 'inspect', 'git-inspector')
  assert.match(inspectOut, /plugin__git_inspector__git_status/)

  assert.match(await runCli('plugin', 'config', 'set', 'git-inspector', 'maxCommits', '5'), /"maxCommits":5/)
  const cfgOut = await runCli('plugin', 'config', 'show', 'git-inspector')
  assert.match(cfgOut, /"maxCommits": 5/)

  const briefOut = await runCli('plugin', 'run', 'git-inspector', 'change-brief', '--workspace', wsDir)
  assert.match(briefOut, /# Git 变更摘要/)

  const hookOut = await runCli(
    'plugin',
    'test-hook',
    'beforeToolCall',
    '--workspace',
    wsDir,
    '--payload',
    JSON.stringify({ tool: 'write_file', args: { path: 'a.ts', content: 'eval("bad")' } })
  )
  assert.match(hookOut, /"pluginId": "code-guard"/)

  const turnOut = await runCli('turn', '/plugin code-guard audit-report', '--workspace', wsDir)
  assert.match(turnOut, /# Code Guard 审计报告/)

  assert.match(await runCli('plugin', 'disable', 'code-guard'), /已停用/)
  assert.match(await runCli('plugin', 'enable', 'code-guard'), /已启用/)
  assert.match(await runCli('plugin', 'uninstall', 'code-guard'), /已卸载/)
})
