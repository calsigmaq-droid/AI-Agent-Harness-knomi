import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import { Store } from '../dist/store.js'
import { message } from '../dist/agent.js'
import { decodeArchive } from '../dist/archive.js'

const root = await realpath(await mkdtemp(join(tmpdir(), 'knomi-menu-window-')))
const home = join(root, 'profile'),
  workspace = join(root, 'workspace'),
  shared = join(root, 'conversation.md')
await mkdir(home)
await mkdir(workspace)
const db = new Store(join(home, 'history.sqlite'))
const active = db.createSession('me', '当前会话', 'demo'),
  pinned = db.createSession('me', '归档讨论', 'demo'),
  recent = db.createSession('me', '临时讨论', 'demo')
for (const [chat, body] of [
  [active, 'active-only'],
  [pinned, 'shared-evidence'],
  [recent, 'discard-me']
]) {
  db.putMessage('me', chat.id, message('turn', 1, 0, 'user', body))
  db.setPref('workspace/me/' + chat.id, workspace)
}
db.putMessage('me', active.id, message('turn', 1, 1, 'assistant', 'branch point'))
db.putMessage('me', active.id, message('later', 2, 0, 'user', 'later question'))
db.putMessage('me', active.id, message('later', 2, 1, 'assistant', 'later answer'))
db.pin('me', pinned.id)
db.setPref('selected/me', active.id)
db.close()
const env = { ...process.env, KNOMI_HOME: home }
delete env.ELECTRON_RUN_AS_NODE
let app, win
const errors = []
async function launch() {
  const executablePath = process.env.KNOMI_TEST_EXECUTABLE
  app = await electron.launch({
    args: executablePath ? [] : ['.'],
    ...(executablePath ? { executablePath } : {}),
    env,
    timeout: 30000
  })
  win = await app.firstWindow()
  win.setDefaultTimeout(8000)
  win.on('pageerror', (e) => errors.push(e.message))
  await win.locator('.history').waitFor()
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async (...args) => {
      const options = args.at(-1)
      if (options.filters?.[0]?.extensions?.join() !== 'md')
        throw new Error('Expected the Markdown save filter')
      return { canceled: false, filePath: path }
    }
  }, shared)
}
const state = () => win.evaluate(() => window.knomi.state())
const row = (id, project = false) =>
  win.locator((project ? '.project-chats > ' : '.history > ') + '.session-row[data-session-id="' + id + '"]')
const menu = () => win.getByRole('menu')
const dialog = () => win.getByRole('dialog')
const button = (name) => win.getByRole('button', { name, exact: true })
async function hoverMenu(id, project = false) {
  const item = row(id, project)
  await item.hover({ position: { x: 8, y: 8 } })
  assert.ok(await item.locator('.icon-button').first().isVisible())
  await item.locator('button[aria-haspopup=menu]').hover()
  await menu().waitFor()
  assert.equal(await menu().getByRole('menuitem').count(), 3)
}
async function wait(check) {
  for (let i = 0; i < 150; i++) {
    if (await check(await state())) return
    await delay(30)
  }
  throw new Error('Chat state did not settle')
}
try {
  await launch()
  const editor = win.getByRole('textbox', { name: '给 knomi 发消息' })
  assert.deepEqual(await win.locator('.assistant .message-actions').first().getByRole('button')
    .evaluateAll(buttons => buttons.map(b => b.getAttribute('aria-label'))), ['复制消息', '导出此消息', '分支到新聊天'])
  assert.equal(await button('分支到新聊天').count(), 2)
  await editor.fill('未发送的草稿')
  assert.equal(await row(pinned.id).locator('button[aria-haspopup=menu]').isVisible(), false)
  await hoverMenu(pinned.id)
  await menu().getByRole('menuitem', { name: '分享会话' }).click()
  assert.equal(await dialog().getAttribute('aria-label'), '分享会话')
  assert.ok(await dialog().getByText(pinned.title, { exact: true }).isVisible())
  assert.equal(await dialog().getByRole('radio').count(), 1)
  assert.ok(await dialog().getByRole('radio', { name: 'Markdown (.md)' }).isChecked())
  await dialog().getByRole('button', { name: '保存 Markdown' }).click()
  await dialog().waitFor({ state: 'hidden' })
  const archive = decodeArchive(await readFile(shared, 'utf8'))
  assert.deepEqual(
    archive.profiles[0].sessions.map((s) => s.id),
    [pinned.id]
  )
  assert.deepEqual(
    archive.profiles[0].sessions[0].messages.map((m) => m.text),
    ['shared-evidence']
  )
  assert.equal((await state()).selected, active.id)
  assert.equal(await editor.inputValue(), '未发送的草稿')
  console.log('PASS · 悬停置顶项分享 Markdown，导出的会话与草稿正确')

  await hoverMenu(pinned.id, true)
  await menu().getByRole('menuitem', { name: '修改名称' }).click()
  const name = dialog().getByRole('textbox', { name: '会话名称' })
  assert.equal(await name.inputValue(), pinned.title)
  await name.fill('  ')
  assert.ok(await dialog().getByRole('button', { name: '保存名称' }).isDisabled())
  await name.fill('接口交接记录')
  await name.press('Enter')
  await dialog().waitFor({ state: 'hidden' })
  await row(pinned.id).getByTitle('接口交接记录', { exact: true }).waitFor()
  await row(pinned.id, true).getByTitle('接口交接记录', { exact: true }).waitFor()
  await row(pinned.id, true).hover({ position: { x: 8, y: 8 } })
  await row(pinned.id, true).getByRole('button', { name: '取消置顶' }).click()
  await wait((s) => s.sessions.find((c) => c.id === pinned.id)?.pinned === 0)
  assert.equal((await state()).selected, active.id)
  assert.equal(await editor.inputValue(), '未发送的草稿')

  await hoverMenu(recent.id)
  await menu().getByRole('menuitem', { name: '删除聊天' }).click()
  assert.ok((await dialog().innerText()).includes(recent.title))
  await dialog().getByRole('button', { name: '取消', exact: true }).click()
  assert.ok((await state()).sessions.some((s) => s.id === recent.id))
  await hoverMenu(recent.id, true)
  await menu().getByRole('menuitem', { name: '删除聊天' }).click()
  await win.keyboard.press('Escape')
  assert.ok((await state()).sessions.some((s) => s.id === recent.id))
  await hoverMenu(recent.id)
  await menu().getByRole('menuitem', { name: '删除聊天' }).click()
  await dialog().getByRole('button', { name: '确认删除', exact: true }).click()
  await wait((s) => !s.sessions.some((c) => c.id === recent.id))
  await row(recent.id).waitFor({ state: 'detached' })
  await row(recent.id, true).waitFor({ state: 'detached' })
  assert.equal((await state()).selected, active.id)
  assert.equal(await editor.inputValue(), '未发送的草稿')
  console.log('PASS · 项目/最近/置顶标题同步，取消和 Esc 保护原记录，确认后只删除目标')

  // A click outside and Escape also dismiss a hover-open menu without performing an action.
  await hoverMenu(active.id)
  await editor.click()
  await menu().waitFor({ state: 'hidden' })
  await hoverMenu(active.id)
  await win.keyboard.press('Escape')
  await menu().waitFor({ state: 'hidden' })
  await button('设置').click()
  await win.getByLabel('界面语言').selectOption('en')
  await button('Close settings').click()
  const trigger = row(active.id, true).locator('button[aria-haspopup=menu]')
  await row(active.id, true).locator('.session-link').focus()
  await trigger.focus()
  await trigger.press('ArrowDown')
  await menu().waitFor()
  assert.equal(await win.locator(':focus').innerText(), 'Share chat')
  await win.keyboard.press('End')
  await win.keyboard.press('Enter')
  await dialog().getByRole('button', { name: 'Confirm deletion' }).waitFor()
  assert.equal((await state()).selected, active.id)
  assert.notEqual(await win.locator(':focus').innerText(), 'Confirm deletion')
  await dialog().getByRole('button', { name: 'Confirm deletion' }).click()
  await wait((s) => s.selected === '')
  await win.getByRole('heading', { level: 1 }).waitFor()
  await app.close()
  await launch()
  const restored = await state()
  assert.equal(restored.selected, '')
  assert.deepEqual(
    restored.sessions.map((c) => c.title),
    ['接口交接记录']
  )
  console.log('PASS · 英文键盘菜单、当前会话删除后回到新对话、重启持久化')

  await row(pinned.id).locator('.session-link').click()
  const composer = win.locator('.bottom-compose textarea')
  async function send(text) {
    await composer.fill(text)
    await composer.press('Enter')
    await wait(s => !s.busy && s.messages.some(m => m.role === 'user' && m.text === text) && s.messages.at(-1)?.role === 'assistant')
  }
  await send('list the project')
  const prefix = (await state()).messages
  await send('later question')
  await button('Branch into new chat').first().click()
  await wait(s => s.selected && s.selected !== pinned.id)
  const branch = await state()
  assert.deepEqual(branch.messages, prefix)
  assert.equal(branch.workspace, workspace)
  await send('branch follow-up')
  await app.close()
  await launch()
  assert.equal((await state()).selected, branch.selected)
  assert.ok((await state()).messages.some(m => m.text === 'branch follow-up'))
  await row(pinned.id).locator('.session-link').click()
  await wait(s => s.selected === pinned.id)
  assert.ok(!(await state()).messages.some(m => m.text === 'branch follow-up'))
  assert.deepEqual(errors, [])
  console.log('PASS · 从指定回答分支、独立续聊并在重启后打开')
} finally {
  await app?.close().catch(() => {})
}
