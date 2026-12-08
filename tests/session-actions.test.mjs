import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Desktop } from '../dist/desktop.js'
import { Store } from '../dist/store.js'
import { message } from '../dist/agent.js'
import { fromBytes } from '../dist/attachments.js'
import { decodeArchive } from '../dist/archive.js'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'knomi-chat-actions-')))
  const home = join(root, 'profile'),
    project = join(root, 'project'),
    md = join(root, 'share.md')
  await mkdir(home)
  await mkdir(project)
  const saves = []
  const d = new Desktop(home, {
    emit() {},
    chooseFolder: async () => project,
    saveArchive: async (format, name) => {
      saves.push({ format, name })
      return md
    }
  })
  t.after(async () => {
    await d.stop()
    d.store.close()
  })
  const first = d.store.createSession('me', '第一条', 'demo')
  const second = d.store.createSession('me', '要分享的 / 笔记', 'demo')
  for (const s of [first, second]) d.store.putMessage('me', s.id, message('t', 1, 0, 'user', s.title))
  d.store.addProfile({ id: 'other', name: 'Other' })
  d.store.import(d.store.archive('me', 'account'), 'other', 'merge')
  await d.act({ type: 'open', id: first.id })
  return { d, home, project, md, saves, first, second, target: { owner: 'me', id: second.id } }
}
test('share and rename use the addressed chat, preserve selection and isolate profiles with matching session IDs', async (t) => {
  const { d, first, second, target, md, saves } = await fixture(t)
  await d.act({ type: 'pin', id: second.id })
  await d.act({ type: 'shareSession', target })
  assert.equal(saves[0].format, 'md')
  assert.ok(!/[<>:"/\\|?*]/.test(saves[0].name))
  const archive = decodeArchive(await readFile(md, 'utf8'))
  assert.deepEqual(
    archive.profiles.flatMap((p) => p.sessions.map((s) => s.id)),
    [second.id]
  )
  assert.deepEqual(
    archive.profiles[0].sessions[0].messages.map((m) => m.text),
    [second.title]
  )
  await assert.rejects(d.act({ type: 'renameSession', target, title: ' \t ' }), /名称/)
  await d.act({ type: 'renameSession', target, title: '  接口复核  ' })
  const session = d.state().sessions.find((s) => s.id === second.id)
  assert.equal(session.title, '接口复核')
  assert.equal(session.pinned, 1)
  assert.equal(d.state().selected, first.id)
  assert.ok(d.search('接口复核').includes(second.id))
  assert.equal(d.store.session('other', second.id).title, second.title)
  await d.act({ type: 'profile', id: 'other' })
  for (const cmd of [
    { type: 'shareSession' },
    { type: 'renameSession', title: 'stale' },
    { type: 'deleteSession', confirmed: true }
  ])
    await assert.rejects(d.act({ ...cmd, target }), /未找到会话/)
  assert.equal(saves.length, 1)
})
test('confirmed deletion atomically cleans chat data, selected pointer and task result link while preserving project memory', async (t) => {
  const { d, home, project, first, second, target } = await fixture(t)
  const prefs = ['workspace', 'permission', 'context']
  for (const [index, key] of prefs.entries())
    d.store.setPref(key + '/me/' + second.id, [project, 'assist', '{}'][index])
  d.store.saveMemory('me', project, 'keep notes')
  d.schedules.edit('me', project, {
    name: 'review',
    prompt: 'check',
    frequency: 'once',
    next: Date.now() + 3600000,
    minutes: 5,
    model: 'demo',
    permission: 'ask'
  })
  const task = d.schedules.all()[0]
  d.store.setPref('scheduledTasks', JSON.stringify([{ ...task, status: '已完成', session: second.id }]))
  await assert.rejects(d.act({ type: 'deleteSession', target, confirmed: false }), /确认/)
  const db = new DatabaseSync(join(home, 'history.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER abort_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'test rollback'); END"
    )
    await assert.rejects(d.act({ type: 'deleteSession', target, confirmed: true }), /test rollback/)
    assert.equal(d.schedules.all()[0].session, second.id)
    assert.equal(d.store.messages('me', second.id).length, 1)
    assert.equal(d.store.pref('workspace/me/' + second.id), project)
    db.exec('DROP TRIGGER abort_delete')
  } finally {
    db.close()
  }
  await d.act({ type: 'deleteSession', target, confirmed: true })
  assert.equal(d.store.session('me', second.id), undefined)
  assert.deepEqual(d.store.messages('me', second.id), [])
  for (const key of prefs) assert.equal(d.store.pref(key + '/me/' + second.id, 'gone'), 'gone')
  assert.equal(d.schedules.all()[0].session, '')
  assert.equal(d.schedules.all()[0].enabled, true)
  assert.equal(d.store.memory('me', project), 'keep notes')
  assert.ok(d.state().projects.includes(project))
  assert.equal(d.state().selected, first.id)
  assert.ok(d.store.session('other', second.id))
  assert.equal(d.store.messages('other', second.id).length, 1)
  await d.act({ type: 'deleteSession', target: { owner: 'me', id: first.id }, confirmed: true })
  assert.equal(d.state().selected, '')
  assert.deepEqual(d.state().sessions, [])
})
test('a running chat can be shared as a snapshot and renamed, and can be deleted after the run finishes', async (t) => {
  const { d, first, second, target, md } = await fixture(t)
  await d.act({ type: 'workspace' })
  await d.act({ type: 'send', text: '示例写入' })
  for (let i = 0; i < 150 && !d.state().approval; i++) await delay(10)
  assert.ok(d.state().approval)
  const current = { owner: 'me', id: first.id }
  await assert.rejects(d.act({ type: 'deleteSession', target: current, confirmed: true }), /仍在运行/)
  await d.act({ type: 'renameSession', target: current, title: '运行记录' })
  await d.act({ type: 'shareSession', target: current })
  const snap = decodeArchive(await readFile(md, 'utf8')).profiles[0].sessions[0]
  assert.equal(snap.title, '运行记录')
  assert.ok(!snap.messages.some((m) => m.state === 'interrupted'))
  await d.act({ type: 'deleteSession', target, confirmed: true })
  assert.equal(d.store.session('me', second.id), undefined)
  await d.stop()
  await d.act({ type: 'deleteSession', target: current, confirmed: true })
  assert.equal(d.state().selected, '')
})

test('branching at a reply inherits its full history, tool refs, checkpoint and project settings', async (t) => {
  const { d, first, project } = await fixture(t)
  const target = { owner: 'me', id: first.id }
  await d.act({ type: 'workspace' })
  await writeFile(join(project, 'sample.txt'), 'stored tool evidence')
  await d.act({ type: 'memory', text: 'shared convention' })
  await d.act({ type: 'permission', value: 'assist' })
  await d.act({ type: 'saveModel', config: { id: 'fixture', model: 'fixture', baseURL: 'http://127.0.0.1:9001', apiKey: '' } })
  const skill = d.skills.install('review.md', '# Review files\nRead the evidence.')
  const attachment = fromBytes('note.txt', Buffer.from('attachment evidence'))
  const requests = []
  let toolRef
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body))
    const delta = [
      call('read_file', { path: 'sample.txt' }), { content: 'first answer' }, { content: 'later answer' },
      call('read_tool_result', { ref: toolRef }), { content: 'branch answer' }
    ][requests.length - 1]
    const frame = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: requests.length * 100, completion_tokens: 5 } }
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n')
  })
  async function send(text, extras = {}) {
    await d.act({ type: 'send', text, ...extras })
    for (let i = 0; i < 150 && d.state().busy; i++) await delay(10)
    assert.equal(d.state().messages.at(-1).state, 'done')
  }
  await send('inspect sample', { attachments: [attachment], skill: skill.id })
  const prefix = d.store.messages('me', first.id)
  const answer = prefix.at(-1)
  toolRef = prefix.find(m => m.role === 'tool' && !m.activity).id
  const checkpoint = d.state().context
  assert.equal(checkpoint.inputTokens, 200)
  const library = d.library().directory
  await send('later question')
  const original = d.store.messages('me', first.id)
  assert.equal(d.state().context.inputTokens, 300)
  await assert.rejects(d.act({ type: 'branchSession', target, message: toolRef }), /找不到所选消息/)
  await assert.rejects(d.act({ type: 'branchSession', target: { ...target, owner: 'other' }, message: answer.id }), /未找到会话/)
  await d.act({ type: 'branchSession', target, message: answer.id })
  const branch = d.state()
  assert.notEqual(branch.selected, first.id)
  assert.deepEqual(d.store.messages('me', branch.selected), prefix)
  assert.deepEqual(branch.context, checkpoint)
  assert.equal(branch.workspace, project)
  assert.equal(d.library().directory, library)
  assert.equal(branch.model, 'fixture')
  assert.equal(branch.permission, 'assist')
  assert.equal(branch.memory, 'shared convention')
  await assert.rejects(d.act({ type: 'branchSession', target, message: answer.id }), /未找到会话/)
  await send('continue here')
  const input = JSON.stringify(requests[3].messages)
  for (const text of ['first answer', 'attachment evidence', 'shared convention']) assert.ok(input.includes(text))
  assert.ok(!input.includes('later question') && !input.includes('later answer'))
  assert.equal(JSON.parse(requests[4].messages.at(-1).content).text, 'stored tool evidence')
  assert.deepEqual(d.store.messages('me', first.id), original)
  assert.equal(d.state().messages.at(-1).text, 'branch answer')
})

test('legacy chats branch at the exact message even with tied timestamps and a newer saved summary', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'knomi-legacy-branch-'))
  const file = join(home, 'history.sqlite')
  const store = new Store(file)
  const source = store.createSession('me', 'Imported', 'demo')
  const target = { owner: 'me', id: source.id }
  for (const [id, role, position] of [['q', 'user', 0], ['b', 'assistant', 1], ['a', 'assistant', 1]]) {
    store.putMessage('me', source.id, { ...message('same-turn', 1, position, role, id), id, at: 1 })
  }
  const context = { covered: 1, summary: 'includes b', signature: 'legacy', used: 80, limit: 8192, reserve: 1024 }
  store.setPref('context/me/' + source.id, JSON.stringify(context))
  store.setPref('selected/me', source.id)
  store.close()
  const legacy = new DatabaseSync(file)
  legacy.exec('ALTER TABLE messages DROP COLUMN reply_context')
  legacy.close()

  const d = new Desktop(home, { emit() {} })
  t.after(() => d.store.close())
  await d.act({ type: 'branchSession', target, message: 'a' })
  assert.deepEqual(d.state().messages.map(m => m.id), ['q', 'a'])
  assert.equal(d.state().context, undefined)
  assert.equal(d.state().workspace, '')
  await d.act({ type: 'open', id: source.id })
  await d.act({ type: 'branchSession', target, message: 'b' })
  assert.deepEqual(d.state().messages.map(m => m.id), ['q', 'a', 'b'])
  assert.deepEqual(d.state().context, context)
})
