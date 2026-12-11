import electron = require('electron')
import type { Command, DesktopBridge, DesktopEvent } from './bridge.js'

const bridge: DesktopBridge = {
  state: () => electron.ipcRenderer.invoke('knomi:state'),
  browser:action=>electron.ipcRenderer.invoke('knomi:browser',action),
  browserBounds:bounds=>electron.ipcRenderer.send('knomi:browserBounds',bounds),
  act: (command: Command) => electron.ipcRenderer.invoke('knomi:act',command),
  search: (term: string) => electron.ipcRenderer.invoke('knomi:search',term),
  library:()=>electron.ipcRenderer.invoke('knomi:library'),
  readNote:path=>electron.ipcRenderer.invoke('knomi:note',path),
  runPlugin:(id,target,args,kind)=>electron.ipcRenderer.invoke('knomi:runPlugin',id,target,args,kind),
  pick:kind=>electron.ipcRenderer.invoke('knomi:pick',kind),
  dropped:async files=>{
    const inputs=[]
    for(const file of files) {
      const path=electron.webUtils.getPathForFile(file)
      if(path) inputs.push({path})
      else {
        if(file.size>4*1024*1024) throw new Error('单个附件上限 4 MiB')
        inputs.push({name:file.name,bytes:new Uint8Array(await file.arrayBuffer())})
      }
    }
    return electron.ipcRenderer.invoke('knomi:drop',inputs)
  },
  subscribe: listener => {
    const deliver = (_: unknown, event: DesktopEvent) => listener(event)
    electron.ipcRenderer.on('knomi:event',deliver)
    return () => { electron.ipcRenderer.off('knomi:event',deliver) }
  }
}
electron.contextBridge.exposeInMainWorld('knomi',bridge)
