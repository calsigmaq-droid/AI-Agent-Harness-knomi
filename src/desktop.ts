import { randomUUID } from 'node:crypto'
import { open, realpath, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeArchive, encodeArchive } from './archive.js'
import { message, runAgent } from './agent.js'
import { ConfigFile, keyFor } from './config.js'
import { Store } from './store.js'
import type { ImportCount } from './store.js'
import type { Command, DesktopEvent, SessionTarget, Snapshot, StepPreview } from './bridge.js'
import type { FileChange, Message, Profile } from './types.js'
import { Workspace } from './workspace.js'
import { profileForIdentity } from './auth.js'
import type { RemoteIdentity } from './auth.js'
import {ProjectLibrary} from './library.js'
import {Skills} from './skills.js'
import {Schedules} from './schedules.js'
import {fromPath,fromBytes,validateAttachments,fileLimit} from './attachments.js'
import type {Attachment,ContextInfo,Permission,Schedule} from './features.js'
import {basename} from 'node:path'
import {stat} from 'node:fs/promises'
import {defaults,updateSettings,type AppSettings} from './preferences.js'
import {WebResearch} from './web.js'
import type {PublicPage} from './web-types.js'
import {appMessage,translate} from './locale.js'
import { PluginManager } from './plugin-manager.js'
import type { PluginHostContext, PluginRunResult } from './plugin-types.js'

export interface DesktopIO {
  chooseFolder(): Promise<string | undefined>
  pickPluginDir?(): Promise<string | undefined>
  openArchive(): Promise<string | undefined>
  saveArchive(format: 'md' | 'json', name: string): Promise<string | undefined>
  emit(event: DesktopEvent): void
  pickFiles?(kind:'files'|'folder'|'skill'|'notes'):Promise<string[]>
  reveal?(path:string):Promise<string>
  browser?():void
  visibleURL?():string
  reader?(page:PublicPage):void
  resetBrowser?(owner:string):void
  preferences?(prefs:AppSettings):void
}
interface ActiveTurn {
  controller: AbortController
  session: string
  draft: Message
  change?: FileChange & { id: string }
  answer?: (allow: boolean) => void
}
function counts(c: ImportCount) {
  return '新增 ' + c.sessions + ' 个会话、' + c.messages + ' 条消息，跳过 ' + c.skipped + ' 条已有消息'
}

export class Desktop {
  readonly store: Store
  readonly config: ConfigFile
  readonly skills:Skills
  readonly plugins: PluginManager
  readonly schedules:Schedules
  private owner: string
  private flight?: ActiveTurn
  private pending?: Promise<void>
  private manualApproval?: { change: FileChange & { id: string }; answer: (allow: boolean) => void }
  private traces=new Map<string,{owner:string;session:string;reply:Message;preview?:StepPreview}>()
  private bundledPluginDirs: string[]
  constructor(readonly dir: string, private io: DesktopIO) {
    this.store = new Store(join(dir,'history.sqlite'))
    this.config = new ConfigFile(join(dir,'models.json'))
    this.owner = this.store.pref('profile','me')
    this.skills=new Skills(this.store)
    this.plugins = new PluginManager(dir)
    this.bundledPluginDirs = [join(import.meta.dirname, '..', 'plugins'), join(process.cwd(), 'plugins')]
    this.schedules=new Schedules(this.store,(task,signal)=>this.runScheduled(task,signal),()=>this.refresh())
  }
  private get selected() { return this.store.pref('selected/' + this.owner) }
  get settings():AppSettings {
    const stored=JSON.parse(this.store.pref('appSettings','{}'))
    // v0.4 saved the entire settings object, including the then-default step ceiling.
    if(stored.maxOutputTokens===undefined&&stored.maxModelSteps===1000)stored.maxModelSteps=defaults.maxModelSteps
    return updateSettings({...defaults},stored)
  }
  private projectPaths(sessions=this.store.navigationSessions(this.owner)):string[] {
    return [...new Set([...sessions.map(s=>s.workspace),this.store.pref(this.draftWorkspaceKey),...JSON.parse(this.store.pref('projects/'+this.owner,'[]'))].filter(Boolean))]
  }
  private rememberProject(path:string) {
    const paths:string[]=JSON.parse(this.store.pref('projects/'+this.owner,'[]'))
    if(!paths.includes(path)) this.store.setPref('projects/'+this.owner,JSON.stringify([...paths,path]))
  }
  private get projectAliases():Record<string,string> {
    return JSON.parse(this.store.pref('projectAliases/'+this.owner,'{}'))
  }
  private get draftWorkspaceKey() {return 'draftWorkspace/'+this.owner}
  private startDraft(path:string) {
    const previous=this.store.pref(this.draftWorkspaceKey)
    if(previous)this.rememberProject(previous)
    if(path)this.rememberProject(path)
    this.store.setPref('selected/'+this.owner,'')
    this.store.setPref(this.draftWorkspaceKey,path)
  }
  private async chooseWorkspace(asNew:boolean, known?:string) {
    const owner=this.owner, selected=this.selected, previous=this.workspace
    if(known!==undefined&&!this.projectPaths().includes(known)) throw new Error('未找到项目')
    const chosen=known??await this.io.chooseFolder()
    if(!chosen)return
    const path=await realpath(chosen)
    if(owner!==this.owner||selected!==this.selected||previous!==this.workspace||this.flight) throw new Error('会话已切换，请重新选择项目')
    if(known!==undefined&&!this.projectPaths().includes(known))throw new Error('未找到项目')
    if(!asNew&&path===previous)return
    this.store.transaction(()=>{
      if(asNew||!selected||previous){this.startDraft(path);return}
      // A saved, unbound chat can acquire its first workspace (including after import).
      this.rememberProject(path)
      this.store.setPref(this.workspaceKey,path)
    })
  }
  private get workspaceKey() { return this.selected ? 'workspace/' + this.owner + '/' + this.selected : this.draftWorkspaceKey }
  private get workspace() { return this.store.pref(this.workspaceKey) }
  private get permission():Permission {return this.store.pref('permission/'+this.owner+'/'+(this.selected||'draft'),'ask') as Permission}
  library() {
    if(!this.workspace) throw new Error('请先选择工作区')
    return new ProjectLibrary(this.dir,this.workspace)
  }
  async picked(kind:'files'|'folder') {
    return this.dropped((await this.io.pickFiles!(kind)).map(path=>({path})))
  }
  async dropped(items:{path?:string;name?:string;bytes?:Uint8Array}[]) {
    if(items.length>12) throw new Error('最多选择 12 个附件')
    const attachments:Attachment[]=[]
    for(const item of items) {
      attachments.push(item.path?await fromPath(item.path,this.dir):fromBytes(item.name??'附件',item.bytes??new Uint8Array()))
      validateAttachments(attachments)
    }
    return attachments
  }
  private get selectedModel() {
    const config = this.config.read()
    const current = this.store.session(this.owner,this.selected)?.model ?? this.store.pref('model/' + this.owner,config.defaultModel)
    return current === 'demo' || config.models.some(m => m.id === current) ? current : config.defaultModel
  }

  state(): Snapshot {
    const profiles = this.store.profiles()
    const selected = this.selected
    const messages = this.store.messages(this.owner,selected)
    const flight = this.flight
    const liveTurns:Snapshot['liveTurns']={}
    for(const trace of this.traces.values()) {
      if(trace.owner!==this.owner||trace.session!==selected)continue
      liveTurns[trace.reply.turn]={preview:trace.preview}
      const i = messages.findIndex(m => m.id === trace.reply.id)
      if (i >= 0) messages[i] = { ...trace.reply }
    }
    const sessions=this.store.navigationSessions(this.owner)
    return { profiles, profile: profiles.find(p => p.id === this.owner)!, selected, messages:messages.map(m=>m.attachments?{...m,attachments:m.attachments.map(({data,...a})=>a)}:m),
      settings:this.settings,projects:this.projectPaths(sessions),projectAliases:this.projectAliases,foldedProjects:JSON.parse(this.store.pref('foldedProjects/'+this.owner,'[]')),
      permission:this.permission,collapsedTools:this.store.pref('toolsCollapsed')==='true',skills:this.skills.list(),
      plugins: this.plugins.list(),
      bundledPlugins: this.plugins.discoverBundled(this.bundledPluginDirs),
      schedules:this.schedules.all().filter(t=>t.owner===this.owner),context:JSON.parse(this.store.pref('context/'+this.owner+'/'+selected,'null'))??undefined,
      sessions, workspace: this.workspace, memory: this.store.memory(this.owner,this.workspace),
      model: this.selectedModel, models: this.config.read().models.map(({apiKey,...m}) => ({ ...m, hasKey: !!keyFor({...m,apiKey}) })),
      configPath: this.config.path, busy: !!flight, liveTurns,approval: flight?.change ?? this.manualApproval?.change }
  }
  search(term: string) { return this.store.search(this.owner,term) }
  private refresh() { this.io.emit({ kind: 'refresh' }) }
  private traceTurn(owner:string,session:string,reply:Message){
    const {turn,started}=reply
    const trace:{owner:string;session:string;reply:Message;preview?:StepPreview}={owner,session,reply}
    this.traces.set(turn,trace)
    let sequence=0,lastPaint=0,savedAt=Date.now(),hasCheckpoint=false
    const visible=()=>this.owner===owner&&this.selected===session
    const append=(text:string,activity?:Message['activity'])=>{
      const entry={...message(turn,started,++sequence,'tool',text),...(activity?{activity}:{})}
      this.store.putMessage(owner,session,entry)
      if(visible())this.refresh()
      return entry.id
    }
    return {
      onTool:(text:string)=>append(text),
      lookupToolResult:(args:unknown)=>this.store.toolResult(owner,session,args),
      onActivity:(kind:'reasoning'|'progress',text:string)=>append(text,kind),
      onPreview:(next?:StepPreview)=>{
        trace.preview=next
        const now=Date.now()
        if(next&&next.text&&now-savedAt>=900){
          this.store.putMessage(owner,session,{...reply,state:'interrupted',text:next.text})
          savedAt=now;hasCheckpoint=true
        }else if(!next&&hasCheckpoint){
          this.store.putMessage(owner,session,{...reply,state:'interrupted',text:reply.text||'上次生成中断。'})
          hasCheckpoint=false
        }
        if(visible()&&(!next||now-lastPaint>=40)){
          this.io.emit({kind:'preview',session,turn,preview:next});lastPaint=now
        }
      },
      onContext:(context:ContextInfo)=>{
        this.store.saveReplyContext(owner,session,reply.id,context)
        if(visible())this.io.emit({kind:'context',session,context})
      }
    }
  }
  private selectModel(id: string) {
    if (id !== 'demo' && !this.config.read().models.some(m => m.id === id)) throw new Error('未知模型')
    this.store.setPref('model/' + this.owner,id)
    if (this.selected) this.store.selectModel(this.owner,this.selected,id)
  }
  private profile(id: string): Profile {
    const p = this.store.profiles().find(p => p.id === id)
    if (!p) throw new Error('未找到账号档案')
    return p
  }
  private switchTo(id: string) {
    const next=this.profile(id).id
    if(this.owner!==next)this.io.resetBrowser?.(next)
    this.owner = next
    this.store.setPref('profile',id)
  }
  // Called by a future main-process auth adapter after a successful sign-in.
  acceptLogin(identity: RemoteIdentity) {
    if (this.flight) throw new Error('请先停止本轮生成')
    const profile = profileForIdentity(identity)
    this.store.transaction(() => { this.store.addProfile(profile); this.switchTo(profile.id) })
    this.refresh()
  }
  private cancel() {
    this.flight?.controller.abort()
    this.flight?.answer?.(false)
  }
  async stop() {
    this.cancel()
    this.manualApproval?.answer(false)
    await this.pending
  }
  private pluginContext(signal?: AbortSignal): PluginHostContext {
    const folder = this.workspace
    const permission = this.permission
    const approve = (change: FileChange) =>
      permission === 'full' || (permission === 'assist' && change.scope === 'library')
        ? Promise.resolve(true)
        : new Promise<boolean>((resolve) => {
            const id = randomUUID()
            this.manualApproval = {
              change: { ...change, id },
              answer: (allow) => {
                this.manualApproval = undefined
                resolve(allow)
                this.refresh()
              }
            }
            this.refresh()
          })
    return {
      workspace: folder ? new Workspace(folder, this.dir) : undefined,
      library: folder ? new ProjectLibrary(this.dir, folder) : undefined,
      approve,
      signal,
      language: this.settings.language
    }
  }
  async runPlugin(
    id: string,
    target: string,
    args: Record<string, unknown> = {},
    kind: 'command' | 'tool' = 'command'
  ): Promise<PluginRunResult> {
    const controller = new AbortController()
    return this.plugins.runCommand(id, target, args, this.pluginContext(controller.signal), kind)
  }
  private targetSession(target: SessionTarget) {
    const session = target?.owner === this.owner && typeof target.id === 'string' ? this.store.session(this.owner, target.id) : undefined
    if (!session) throw new Error('未找到会话')
    return session
  }
  async act(command: Command): Promise<string | undefined> {
    if (this.flight && !['cancel','approve','collapseTools','browser','revealLibrary','settings','foldProject','shareSession','renameSession','deleteSession','renameProject','deleteProject'].includes(command.type)) throw new Error('请先停止本轮生成')
    switch (command.type) {
      case 'new': this.store.transaction(()=>this.startDraft(''));break
      case 'settings': {
        const next=updateSettings(this.settings,command.patch)
        this.store.setPref('appSettings',JSON.stringify(next));this.io.preferences?.(next);break
      }
      case 'foldProject': {
        if(!this.projectPaths().includes(command.path))throw new Error('未找到项目')
        const key='foldedProjects/'+this.owner,folded=new Set<string>(JSON.parse(this.store.pref(key,'[]')))
        if(folded.has(command.path))folded.delete(command.path);else folded.add(command.path)
        this.store.setPref(key,JSON.stringify([...folded]));break
      }
      case 'projectChat': await this.chooseWorkspace(true,command.path);break
      case 'renameProject':
      case 'deleteProject': {
        const target=command.target
        if(!target?.path||target.owner!==this.owner)throw new Error('未找到项目')
        const {path,owner}=target
        this.store.transaction(()=>{
          const chats=this.store.navigationSessions(owner)
          if(!this.projectPaths(chats).includes(path))throw new Error('未找到项目')
          const aliases=this.projectAliases
          if(command.type==='renameProject'){
            const name=typeof command.name==='string'?command.name.trim():''
            if(!name)throw new Error('请输入项目显示名称')
            if(name===basename(path))delete aliases[path]
            else aliases[path]=name
            this.rememberProject(path)
          }else{
            if(command.confirmed!==true)throw new Error('请先确认删除项目')
            const ids=new Set(chats.filter(c=>c.workspace===path).map(c=>c.id))
            if(!Array.isArray(command.sessionIds)||command.sessionIds.length!==ids.size||new Set(command.sessionIds).size!==ids.size||!command.sessionIds.every(id=>ids.has(id)))
              throw new Error('关联会话已变化，请重新确认')
            if([...this.traces.values()].some(t=>t.owner===owner&&ids.has(t.session)))throw new Error('项目中有会话正在运行，请结束后再删除')
            const selectedRemoved=ids.has(this.selected)
            this.schedules.unlinkResults(owner,ids)
            for(const id of ids)this.store.deleteSessionRows(owner,id)
            const draft=this.store.pref(this.draftWorkspaceKey)
            if(selectedRemoved||draft===path){
              if(draft&&draft!==path)this.rememberProject(draft)
              this.store.setPref(this.draftWorkspaceKey,'')
            }
            for(const key of ['projects/'+owner,'foldedProjects/'+owner]){
              const paths:string[]=JSON.parse(this.store.pref(key,'[]'))
              this.store.setPref(key,JSON.stringify(paths.filter(p=>p!==path)))
            }
            delete aliases[path]
          }
          this.store.setPref('projectAliases/'+owner,JSON.stringify(aliases))
        })
        break
      }
      case 'open':
      case 'pin':
        if (!this.store.session(this.owner,command.id)) throw new Error('未找到会话')
        if (command.type === 'open') this.store.setPref('selected/' + this.owner, command.id)
        else this.store.pin(this.owner,command.id)
        break
      case 'profile': this.switchTo(command.id); break
      case 'branchSession': {
        const source = this.targetSession(command.target)
        if (source.id !== this.selected) throw new Error('未找到会话')
        if ([...this.traces.values()].some(t => t.owner === this.owner && t.session === source.id && t.reply.id === command.message))
          throw new Error('请先停止本轮生成')
        const title = translate(this.settings.language, '分支 · {title}', { title: source.title })
        this.store.branchSession(this.owner, source, command.message, title)
        break
      }
      case 'renameSession': {
        const session = this.targetSession(command.target)
        this.store.renameSession(this.owner, session.id, command.title)
        break
      }
      case 'deleteSession': {
        const session = this.targetSession(command.target)
        if (command.confirmed !== true) throw new Error('请先确认删除聊天')
        if ([...this.traces.values()].some(t => t.owner === this.owner && t.session === session.id))
          throw new Error('此会话仍在运行，请结束后再删除')
        this.store.transaction(() => {
          const path = this.store.pref('workspace/' + this.owner + '/' + session.id)
          if (path) this.rememberProject(path)
          this.schedules.unlinkResults(this.owner, new Set([session.id]))
          this.store.deleteSessionRows(this.owner, session.id)
        })
        break
      }
      case 'createProfile': {
        const name = command.name.trim()
        if (!name || name.length > 80) throw new Error('请输入 1 至 80 个字符的档案名称')
        const id = 'local-' + randomUUID()
        this.store.addProfile({ id, name }); this.switchTo(id)
        break
      }
      case 'mergeMe': {
        const target = this.profile(command.target)
        if (target.id === 'me') throw new Error('请选择另一个目标档案')
        return counts(this.store.import(this.store.archive('me','account'),target.id,'merge'))
      }
      case 'model': this.selectModel(command.id); break
      case 'saveModel': this.config.saveModel(command.config); this.selectModel(command.config.id); return '模型配置已保存'
      case 'workspace': await this.chooseWorkspace(false);break
      case 'detach':
        if(this.selected)throw new Error('只有新会话可以解除项目关联')
        this.store.transaction(()=>this.startDraft(''));break
      case 'memory':
        if (command.text.length > 8000) throw new Error('记忆最多 8000 字符')
        this.store.saveMemory(this.owner,this.workspace,command.text); return '记忆已保存'
      case 'shareSession':
      case 'export': {
        const shared = command.type === 'shareSession' ? this.targetSession(command.target) : undefined
        const scope = command.type === 'export' ? command.scope : 'session'
        const format = command.type === 'export' ? command.format : 'md'
        const data = this.store.archive(this.owner,scope,shared?.id ?? this.selected,command.type === 'export' ? command.message : undefined)
        if (shared) {
          const transcript = data.profiles[0].sessions[0]
          const pending = new Set([...this.traces.values()].filter(t => t.owner === this.owner && t.session === shared.id).map(t => t.reply.id))
          transcript.messages = transcript.messages.filter(m => !pending.has(m.id))
        }
        const label = shared && Array.from(shared.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g,'-').trim()).slice(0,46).join('')
        const name = 'knomi-' + (label || scope) + '-' + new Date().toISOString().slice(0,10) + '.' + format
        const file = await this.io.saveArchive(format,name)
        if (!file) return
        const temp = file + '.' + randomUUID() + '.tmp'
        const handle = await open(temp, 'wx', 0o600)
        try {
          try { await handle.writeFile(encodeArchive(data,format)) } finally { await handle.close() }
          await rename(temp,file)
        } finally { await rm(temp,{force:true}) }
        return '已导出至 ' + file
      }
      case 'import': {
        const file = await this.io.openArchive()
        if (!file) return
        return counts(this.store.import(decodeArchive(await readFile(file,'utf8'),this.profile(this.owner)),this.owner,command.mode))
      }
      case 'send': this.send(command.text,command.attachments??[],command.skill); break
      case 'permission':
        if(!['ask','assist','full'].includes(command.value)) throw new Error('未知授权模式')
        this.store.setPref('permission/'+this.owner+'/'+(this.selected||'draft'),command.value);break
      case 'collapseTools':this.store.setPref('toolsCollapsed',String(command.value));break
      case 'installSkill': {
        const [file]=await this.io.pickFiles!('skill')
        if(!file) return
        if((await stat(file)).size>64000) throw new Error('Skill 文件过大')
        return '已安装 '+this.skills.install(file,await readFile(file,'utf8')).name
      }
      case 'removeSkill':this.skills.remove(command.id);return 'Skill 已卸载'
      case 'installPlugin': {
        const chosen = command.path ?? (await this.io.pickPluginDir?.())
        if (!chosen) return
        const installed = await this.plugins.install(chosen, {
          link: command.link,
          enable: true,
          ctx: this.pluginContext()
        })
        return '已安装插件 ' + installed.name
      }
      case 'uninstallPlugin':
        await this.plugins.uninstall(command.id)
        return '插件已卸载'
      case 'togglePlugin': {
        const updated = await this.plugins.setEnabled(command.id, command.enabled, this.pluginContext())
        return updated.enabled ? '已启用插件 ' + updated.name : '已停用插件 ' + updated.name
      }
      case 'configurePlugin': {
        const updated = await this.plugins.configure(command.id, command.config, this.pluginContext())
        return '已保存插件配置 · ' + updated.name
      }
      case 'reloadPlugins':
        await this.plugins.reload(this.pluginContext())
        return '插件状态已刷新'
      case 'importFile': {
        const lib=this.library(),files=await this.io.pickFiles!('notes')
        for(const file of files) {
          if((await stat(file)).size>fileLimit*8) throw new Error('附加文件上限 32 MiB')
          lib.addFile(basename(file),await readFile(file))
        }
        return files.length?'已导入 '+files.length+' 个文件':undefined
      }
      case 'revealLibrary': {const error=await this.io.reveal!(this.library().directory);if(error)throw new Error(error);break}
      case 'browser':this.io.browser!();break
      case 'saveSchedule':
        if(command.task.model!=='demo'&&!this.config.read().models.some(m=>m.id===command.task.model)) throw new Error('所选模型不存在')
        this.schedules.edit(this.owner,this.workspace,command.task,command.id);return '定时任务已保存'
      case 'schedule':this.schedules.change(this.owner,command.id,command.action);break
      case 'cancel': this.cancel(); break
      case 'approve': {
        const flight = this.flight
        if (flight?.change && flight.change.id === command.id) {
          flight.answer?.(command.allow === true)
          break
        }
        if (this.manualApproval?.change.id === command.id) {
          this.manualApproval.answer(command.allow === true)
          break
        }
        throw new Error('修改请求已结束')
        break
      }
      default: throw new Error('未知操作')
    }
  }

  private send(raw: string,attachments:Attachment[],skillId?:string) {
    attachments=validateAttachments(attachments)
    const skill=this.skills.list().find(s=>s.id===skillId)
    if(skillId&&!skill) throw new Error('此 Skill 已卸载')
    if(skillId==='map-project'&&!this.workspace) throw new Error('请先选择要分析的工作区')
    const prompt = raw.trim() || (attachments.length?'查看附件':skill?'执行 '+skill.name:'')
    if (!prompt || prompt.length > 32000) throw new Error('请输入 1 至 32000 个字符')
    const owner = this.owner, modelId = this.selectedModel, folder = this.workspace,permission=this.permission
    const library=folder?this.library():undefined
    const model = this.config.read().models.find(m => m.id === modelId)
    const turn = randomUUID(), started = Date.now()
    const draft = message(turn,started,2**52,'assistant','')
    const { session, history } = this.store.transaction(() => {
      const session = this.selected || this.store.createSession(owner,Array.from(prompt.split('\n')[0]).slice(0,46).join(''),modelId).id
      this.store.setPref('selected/' + owner,session)
      this.store.setPref(this.workspaceKey,folder)
      const history = this.store.messages(owner,session,'model')
      this.store.setPref('permission/'+owner+'/'+session,permission)
      this.store.putMessage(owner,session,{...message(turn,started,0,'user',prompt),...(attachments.length?{attachments}:{}),...(skill?{skill:skill.name}:{})})
      this.store.putMessage(owner,session,{ ...draft, state: 'interrupted', text: '上次生成中断。' })
      return { session, history }
    })
    const flight: ActiveTurn = { controller: new AbortController(), session, draft }
    this.flight = flight
    const trace=this.traceTurn(owner,session,draft)
    this.refresh()
    let lastPaint = 0, lastSave = started
    const approve = (change: FileChange) => permission==='full'||(permission==='assist'&&change.scope==='library')?Promise.resolve(true):new Promise<boolean>(resolve => {
      flight.change = { ...change, id: randomUUID() }
      flight.answer = allow => {
        flight.change = undefined; flight.answer = undefined
        resolve(allow); this.refresh()
      }
      this.refresh()
    })
    const contextKey='context/'+owner+'/'+session
    const prefs=this.settings
    this.pending = runAgent({ prompt, history, model, memory: this.store.memory(owner,folder),library,skill,attachments,
      plugins: this.plugins,
      maxModelSteps:prefs.maxModelSteps,maxOutputTokens:prefs.maxOutputTokens,language:prefs.language,
      web:prefs.webAccess?new WebResearch(p=>{if(this.owner===owner&&this.selected===session){this.io.reader?.(p);this.io.emit({kind:'browserPage',page:p})}},()=>this.io.visibleURL?.()??''):undefined,
      context:JSON.parse(this.store.pref(contextKey,'null'))??undefined,...trace,
      workspace: folder ? new Workspace(folder,this.dir) : undefined, signal: flight.controller.signal, approve,
      onText: delta => {
        draft.text += delta
        const now = Date.now()
        if (now - lastPaint >= 40) {
          this.io.emit({ kind: 'draft', session, id: draft.id, text: draft.text }); lastPaint = now
        }
        if (now - lastSave >= 900) { this.store.putMessage(owner,session,{ ...draft, state: 'interrupted' }); lastSave = now }
      }
    }).catch(error => {
      const canceled = flight.controller.signal.aborted
      draft.state = canceled ? 'interrupted' : 'error'
      const detail = appMessage(prefs.language,canceled ? '已停止生成。' : String(error.message || error))
      draft.text += (draft.text ? '\n\n' : '') + detail
    }).finally(() => {
      this.store.putMessage(owner,session,draft)
      this.flight = undefined
      this.traces.delete(turn)
      this.refresh()
    })
  }
  private async runScheduled(task:Schedule,signal:AbortSignal) {
    const turn=randomUUID(),now=Date.now(),{owner,session}=task
    const model=this.config.read().models.find(m=>m.id===task.model)
    const skill=this.skills.list().find(s=>s.id===task.skill)
    const reply=message(turn,now,2**52,'assistant','')
    this.store.putMessage(owner,session,{...message(turn,now,0,'user',task.prompt),...(skill?{skill:skill.name}:{})})
    this.store.setPref('permission/'+owner+'/'+session,task.permission)
    this.store.putMessage(owner,session,{...reply,state:'interrupted',text:'任务运行中断'})
    let needsApproval=false
    const trace=this.traceTurn(owner,session,reply)
    try {
      if(!model&&task.model!=='demo') throw new Error('任务模型已移除')
      if(task.skill&&!skill) throw new Error('任务使用的 Skill 已卸载')
      const prefs=this.settings
      await runAgent({prompt:task.prompt,history:[],model,skill,memory:this.store.memory(owner,task.workspace),signal,
        plugins: this.plugins,
        maxModelSteps:prefs.maxModelSteps,maxOutputTokens:prefs.maxOutputTokens,language:prefs.language,web:prefs.webAccess?new WebResearch():undefined,
        workspace:task.workspace?new Workspace(task.workspace,this.dir):undefined,library:task.workspace?new ProjectLibrary(this.dir,task.workspace):undefined,
        approve:async change=>{
          if(task.permission==='full'||(task.permission==='assist'&&change.scope==='library')) return true
          needsApproval=true
          trace.onTool('待人工批准 · '+change.path+'\n'+change.after)
          return false
        },onText:text=>{reply.text+=text},...trace})
      return needsApproval?'待人工处理':'已完成'
    } catch(error) {reply.state=signal.aborted?'interrupted':'error';reply.text+='\n'+(error as Error).message;return '失败 · '+(error as Error).message}
    finally {this.store.putMessage(owner,session,reply);this.traces.delete(turn)}
  }
}
