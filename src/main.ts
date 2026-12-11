import { app, BrowserWindow, dialog, ipcMain, Menu, shell,nativeTheme } from 'electron'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Desktop } from './desktop.js'
import type { Command } from './bridge.js'
import {DockBrowser} from './browser.js'
import type {BrowserAction,DockBounds} from './web-types.js'
import type {AppSettings} from './preferences.js'
import {nextZoom,zoomShortcut} from './preferences.js'
import {translate} from './locale.js'

app.setName('knomi')
const dir = resolve(process.env.KNOMI_HOME || join(app.getPath('appData'),'knomi'))
mkdirSync(dir,{ recursive: true, mode: 0o700 })
app.setPath('userData',dir)
const page = join(import.meta.dirname,'..','assets','index.html')
const sourceURL = pathToFileURL(page).href
let window: BrowserWindow | undefined
let backend: Desktop
let quitting = false
let timer:ReturnType<typeof setInterval>|undefined
const publish=(event:unknown)=>{if(window&&!window.webContents.isDestroyed())window.webContents.send('knomi:event',event)}
function installShortcuts(wc:Electron.WebContents) {
  wc.on('before-input-event',(event,input)=>{
    const action=zoomShortcut(input,process.platform)
    if(!action)return
    event.preventDefault()
    const current=backend.settings.zoom,next=nextZoom(current,action)
    if(next!==current)void backend.act({type:'settings',patch:{zoom:next}}).then(()=>publish({kind:'refresh'}))
  })
}
const browser=new DockBrowser(state=>publish({kind:'browserStatus',state}),installShortcuts)
function applyAppearance(p:AppSettings) {
  nativeTheme.themeSource=p.theme
  if(window&&!window.isDestroyed()&&Math.abs(window.webContents.getZoomFactor()-p.zoom/100)>.0001){
    window.webContents.setZoomFactor(p.zoom/100);browser.updateZoom()
  }
}
const text=(s:string)=>translate(backend.settings.language,s)

function showWindow() {
  if (window && !window.isDestroyed()) { window.show(); window.focus(); return }
  nativeTheme.themeSource=backend.settings.theme
  window = new BrowserWindow({
    title: 'knomi', width: 1220, height: 800, minWidth: 760, minHeight: 540, show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors?'#191c1b':'#ffffff', autoHideMenuBar: true, icon: join(import.meta.dirname,'..','assets','knomi.png'),
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 17,y: 18 } } : {}),
    webPreferences: { preload: join(import.meta.dirname,'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  installShortcuts(window.webContents)
  window.webContents.on('will-navigate',event => { event.preventDefault() })
  browser.attach(window)
  browser.reset(backend.store.pref('profile','me'))
  window.once('ready-to-show',() => {applyAppearance(backend.settings);window?.show()})
  window.on('closed',() => { browser.reset();window = undefined; void backend.stop() })
  void window.loadFile(page)
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance',() => { if (app.isReady()) showWindow() })
  void app.whenReady().then(() => {
    backend = new Desktop(realpathSync(dir),{
      browser:()=>publish({kind:'showBrowser'}),visibleURL:()=>browser.currentURL(),reader:p=>browser.showReader(p.url),
      resetBrowser:owner=>browser.reset(owner),preferences:applyAppearance,reveal:path=>shell.openPath(path),
      pickFiles:async kind=>(await dialog.showOpenDialog(window!,{title:text({skill:'导入 Markdown Skill',notes:'导入项目附加文件',files:'添加文件',folder:'添加文件夹'}[kind]),
        properties:kind==='folder'?['openDirectory']:kind==='skill'?['openFile']:['openFile','multiSelections'],
        ...(kind==='skill'?{filters:[{name:'Markdown',extensions:['md','markdown']}]}:{})})).filePaths,
      chooseFolder: async () => (await dialog.showOpenDialog(window!,{ title:text('选择工作区'), properties: ['openDirectory'] })).filePaths[0],
      pickPluginDir: async () => (await dialog.showOpenDialog(window!,{ title:text('选择插件目录'), properties: ['openDirectory'] })).filePaths[0],
      openArchive: async () => (await dialog.showOpenDialog(window!,{ title:text('导入聊天记录'), properties: ['openFile'],
        filters: [{ name:text('聊天记录文件'), extensions: ['md','json'] }] })).filePaths[0],
      saveArchive: async (format,name) => (await dialog.showSaveDialog(window!,{ title:text('导出聊天记录'), defaultPath: name,
        filters: [{ name: format === 'md' ? 'Markdown' : 'JSON', extensions: [format] }] })).filePath,
      emit: event => { if (window && !window.webContents.isDestroyed()) window.webContents.send('knomi:event',event) }
    })
    const trusted = (event: Electron.IpcMainInvokeEvent) => {
      if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== sourceURL) throw new Error('窗口来源无效')
    }
    ipcMain.handle('knomi:state',event => { trusted(event); return backend.state() })
    ipcMain.handle('knomi:search',(event,term: string) => { trusted(event); return backend.search(term) })
    ipcMain.handle('knomi:act',(event,command: Command) => { trusted(event); return backend.act(command) })
    ipcMain.handle('knomi:library',event=>{trusted(event);return backend.library().view()})
    ipcMain.handle('knomi:note',(event,path:string)=>{trusted(event);return backend.library().read(path)})
    ipcMain.handle('knomi:runPlugin',(event,id:string,target:string,args?:Record<string,unknown>,kind?:'command'|'tool')=>{
      trusted(event)
      return backend.runPlugin(id,target,args,kind)
    })
    ipcMain.handle('knomi:pick',(event,kind:'files'|'folder')=>{trusted(event);if(!['files','folder'].includes(kind))throw new Error('无效附件类型');return backend.picked(kind)})
    ipcMain.handle('knomi:drop',(event,items)=>{trusted(event);return backend.dropped(items)})
    ipcMain.handle('knomi:browser',(event,action:BrowserAction)=>{trusted(event);return browser.action(action)})
    ipcMain.on('knomi:browserBounds',(event,bounds:DockBounds|null)=>{if(event.sender===window?.webContents&&event.senderFrame===event.sender.mainFrame&&event.senderFrame.url===sourceURL)browser.bounds(bounds)})
    void backend.plugins.ensureStarted().then(()=>publish({kind:'refresh'})).catch(()=>{})
    timer=setInterval(()=>backend.schedules.tick(),1000)
    if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },{ role: 'editMenu' },{ role: 'windowMenu' }
    ]))
    else Menu.setApplicationMenu(null)
    showWindow()
    app.on('activate',showWindow)
  }).catch(e => { dialog.showErrorBox('knomi',String(e)); app.quit() })
  app.on('window-all-closed',() => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit',event => {
    if (!backend || quitting) return
    event.preventDefault()
    quitting = true
    clearInterval(timer)
    void Promise.allSettled([backend.stop(),backend.schedules.stop(),backend.plugins.stopAll()]).finally(() => { backend.store.close(); app.quit() })
  })
}
