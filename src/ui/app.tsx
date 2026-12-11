import {LanguageContext,translator} from './language.js'
import {appMessage} from '../locale.js'
import {SettingsPage,type SettingsTab} from './settings.js'
import {ProjectList} from './projects.js'
import {SessionRow,SessionMenu,SessionDialog,type RowMenu,type ChatDialog} from './session-actions.js'
import {ProjectActionMenu,ProjectDialog,type ProjectMenu,type ProjectDialogState} from './project-actions.js'
import {BrowserPane} from './browser-pane.js'
import type {PublicPage} from '../web-types.js'
import { Fragment,useCallback, useEffect, useRef, useState } from 'react'
import {ContextMeter} from './context-meter.js'
import {groupTurns,TurnProgress} from './turn-progress.js'
import {usePaneLayout} from './pane-layout.js'
import { createRoot } from 'react-dom/client'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ArrowDownToLine, ArrowUp, BookOpen, Check, ChevronDown, ChevronRight, ChevronsUpDown, Code2, Copy, GitBranch,
  Database, FileCode2, FolderClosed, FolderOpen, FolderTree, HardDrive, MessageSquare, PanelLeft,
  Plus, Plug, Search, Settings2, SlidersHorizontal, Square, Terminal, Waypoints, X,Layers,CalendarClock,Globe,FolderArchive,Paperclip,ShieldCheck,PanelBottomClose,PanelBottomOpen,Image as ImageIcon } from 'lucide-react'
import type { Command, Snapshot } from '../bridge.js'
import { IconButton, leaf, Mark, Modal } from './controls.js'
import type { Panel } from './controls.js'
import { Panels } from './panels.js'
import './styles.css'
import {permissionNames} from '../features.js'
import type {Permission,Skill,Attachment,LibraryView} from '../features.js'
import {SkillsPage,TasksPage} from './manage.js'
import {PluginsPage} from './plugins.js'
import {FileNavigator,Inspector} from './project-view.js'

const api = window.knomi
function App() {
  const [s,setState] = useState<Snapshot>()
  const language=s?.settings.language??'zh-CN'
  const ui=translator(language)
  const [panel,setPanel] = useState<Panel>()
  const [rowMenu,setRowMenu] = useState<({kind:'chat'}&RowMenu)|({kind:'project'}&ProjectMenu)>()
  const [chatDialog,setChatDialog] = useState<({kind:'chat'}&ChatDialog)|({kind:'project'}&ProjectDialogState)>()
  const closeRowMenu = useCallback(() => setRowMenu(undefined), [])
  const [notice,setNotice] = useState('')
  const [text,setText] = useState('')
  const [page,setPage]=useState<'chat'|'skills'|'plugins'|'tasks'|'settings'>('chat')
  const [settingsTab,setSettingsTab]=useState<SettingsTab>('general'),[modelShortcut,setModelShortcut]=useState(false)
  const [skill,setSkill]=useState<Skill>(),[attachments,setAttachments]=useState<Attachment[]>([])
  const [addMenu,setAddMenu]=useState(false),[drag,setDrag]=useState(false)
  const [tree,setTree]=useState(false),[drawer,setDrawer]=useState<'graph'|'file'|'browser'>()
  const [browserPage,setBrowserPage]=useState<PublicPage>()
  const [library,setLibrary]=useState<LibraryView>(),[file,setFile]=useState<{path:string;text:string}>()
  const libraryEpoch=useRef(0)
  const [collapsed,collapse] = useState(false)
  const [models,showModels] = useState(false)
  const [pins,showPins] = useState(true)
  const [recent,showRecent] = useState(true)
  const [sending,setSending] = useState(false)
  const compose = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const stayAtEnd = useRef(true)
  const refreshId = useRef(0)
  const workspaceSwitch=useRef<{owner:string;path:string} | undefined>(undefined)
  const load = useCallback(async () => {
    const seq = ++refreshId.current
    const next = await api.state()
    if (seq === refreshId.current) setState(next)
    return next
  },[])
  useEffect(() => {
    const cleanup = api.subscribe(e => {
      if (e.kind === 'refresh') void load().catch(err => setNotice(String(err.message)))
      else if(e.kind==='browserPage'||e.kind==='showBrowser'){
        if(e.kind==='browserPage')setBrowserPage(e.page)
        setPage('chat');setDrawer('browser');setTree(false)
      }else if(e.kind==='preview')setState(prev=>prev?.selected===e.session&&Object.hasOwn(prev.liveTurns,e.turn)?
        {...prev,liveTurns:{...prev.liveTurns,[e.turn]:{preview:e.preview}}}:prev)
      else if(e.kind==='context')setState(prev=>prev?.selected===e.session?{...prev,context:e.context}:prev)
      else if(e.kind==='draft')setState(prev => prev?.busy && prev.selected === e.session ? {
        ...prev, messages: prev.messages.map(m => m.id === e.id ? { ...m, text: e.text } : m)
      } : prev)
    })
    void load().catch(e => setNotice(e.message))
    return cleanup
  },[load])
  useEffect(()=>{
    document.documentElement.lang=language
    const media=window.matchMedia('(prefers-color-scheme: dark)')
    const apply=()=>{document.documentElement.dataset.theme=s?.settings.theme==='system'||!s?.settings.theme?(media.matches?'dark':'light'):s.settings.theme}
    apply();media.addEventListener('change',apply)
    return ()=>media.removeEventListener('change',apply)
  },[s?.settings.theme,language])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''),6500)
    return () => clearTimeout(timer)
  },[notice])
  const act = useCallback(async (command: Command) => {
    const switching=command.type==='workspace'&&s?.selected&&s.workspace?{owner:s.profile.id,path:s.workspace}:undefined
    if(switching)workspaceSwitch.current=switching
    try {
      setNotice('')
      const result = await api.act(command)
      if(command.type==='open') setPage('chat')
      if (result) setNotice(result)
      const next=await load()
      if(switching && workspaceSwitch.current===switching && (next.selected||next.profile.id!==switching.owner||next.workspace===switching.path)) workspaceSwitch.current=undefined
      return true
    } catch (e) {
      if(switching&&workspaceSwitch.current===switching) workspaceSwitch.current=undefined
      setNotice((e as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,''))
      if(command.type==='deleteProject')await load().catch(()=>{})
      return false
    }
  },[load,s?.selected,s?.workspace,s?.profile.id])
  const newChat=useCallback(async()=>{
    if(await act({type:'new'})){
      setPage('chat');setText('');setSkill(undefined);setAttachments([])
      requestAnimationFrame(()=>compose.current?.focus())
    }
  },[act])
  const panes=usePaneLayout(s?.settings,collapsed,page==='chat'&&!!drawer,act)
  useEffect(() => {
    const from=workspaceSwitch.current
    const keepDraft=from&&s?.profile.id===from.owner&&!s.selected&&s.workspace&&s.workspace!==from.path
    workspaceSwitch.current=undefined
    if(keepDraft){setPage('chat');setPanel(undefined)}
    else {setText('');setSkill(undefined);setAttachments([])}
    setAddMenu(false); showModels(false); stayAtEnd.current = true
    if (!panel) compose.current?.focus()
  },[s?.profile.id,s?.selected])
  useEffect(()=>{libraryEpoch.current++;setLibrary(undefined);setDrawer(d=>d==='browser'?d:undefined);setFile(undefined);setTree(false)},[s?.workspace,s?.profile.id])
  useEffect(()=>{setBrowserPage(undefined);setDrawer(undefined)},[s?.profile.id])
  const readLibrary=useCallback(async()=>{
    const epoch=++libraryEpoch.current
    try {const data=await api.library();if(epoch===libraryEpoch.current){setLibrary(data);return data}}
    catch(e){if(epoch===libraryEpoch.current)setNotice((e as Error).message)}
  },[])
  useEffect(()=>{if(s?.workspace&&(tree||drawer==='graph'||drawer==='file')&&!s.busy) void readLibrary()},[s?.workspace,s?.busy,tree,drawer,readLibrary])
  useEffect(()=>{
    if(drawer!=='file'||!file?.path) return
    let current=true
    void api.readNote(file.path).then(next=>{if(current)setFile({path:file.path,text:next})}).catch(e=>{if(current)setNotice(e.message)})
    return ()=>{current=false}
  },[drawer,file?.path,library])
  useEffect(() => { if (stayAtEnd.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight },[s?.messages])
  useEffect(() => {
    const node = compose.current
    if (node) { node.style.height = 'auto'; node.style.height = Math.min(160,Math.max(52,node.scrollHeight)) + 'px' }
  },[text,s?.selected])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {showModels(false);setAddMenu(false);setTree(false)}
      if (panel || chatDialog || s?.busy || !(e.metaKey || e.ctrlKey)) return
      if (e.key === ',') {e.preventDefault();setSettingsTab('general');setModelShortcut(false);setPage('settings')}
      if (e.key.toLowerCase() === 'k') { e.preventDefault(); setPanel('search') }
      if (e.key.toLowerCase() === 'n') { e.preventDefault();void newChat() }
    }
    window.addEventListener('keydown',key)
    return () => window.removeEventListener('keydown',key)
  },[s?.busy,panel,chatDialog,newChat])
  useEffect(()=>{
    if(rowMenu && (!rowMenu.anchor.isConnected || rowMenu.target.owner!==s?.profile.id)) setRowMenu(undefined)
    if(chatDialog && (chatDialog.target.owner!==s?.profile.id || (chatDialog.kind==='chat'?!s?.sessions.some(chat=>chat.id===chatDialog.target.id):!s?.projects.includes(chatDialog.target.path)))) setChatDialog(undefined)
  },[s?.profile.id,s?.sessions,s?.projects,rowMenu,chatDialog,collapsed])
  if (!s) return <main className="loading"><span className="wordmark">knomi</span>{notice || ui("正在打开工作区…")}</main>
  const state = s
  const busy = state.busy || sending
  const selected = s.sessions.find(c => c.id === s.selected)
  const currentModel = s.models.find(m => m.id === s.model)?.model ?? ui("本地演示")
  const activePlugins = s.plugins.filter(p => p.status === 'active')
  function settings(tab:SettingsTab,shortcut=false){showModels(false);setAddMenu(false);setPanel(undefined);setNotice('');setSettingsTab(tab);setModelShortcut(shortcut);setPage('settings')}
  function popup(next: Panel) { showModels(false); setNotice('');if(next==='models')settings('models',true);else setPanel(next) }
  async function send() {
    if ((!text.trim()&&!attachments.length&&!skill) || busy) return
    setSending(true); stayAtEnd.current = true; showModels(false)
    if (await act({ type: 'send',text,attachments,skill:skill?.id })) {setText('');setAttachments([]);setSkill(undefined);setAddMenu(false)}
    setSending(false)
  }
  const row = (chat: Snapshot['sessions'][number], project:boolean) => <SessionRow key={chat.id} chat={chat} owner={state.profile.id}
    project={project} selected={chat.id===state.selected} busy={busy} expandedId={rowMenu?.anchor.id} act={act} openMenu={m=>setRowMenu({...m,kind:'chat'})}/>
  const runningChat = (id:string) => (state.busy && state.selected===id) || state.schedules.some(t=>t.status==='运行中'&&t.session===id)
  const runningProject=(path:string)=>state.sessions.some(c=>c.workspace===path&&runningChat(c.id))
  const dialogChat = chatDialog?.kind==='chat'&&chatDialog.target.owner===state.profile.id ? state.sessions.find(chat=>chat.id===chatDialog.target.id) : undefined
  const closeChatDialog = () => {
    const anchor=chatDialog?.anchor
    setChatDialog(undefined)
    requestAnimationFrame(()=>{
      if(!document.querySelector('dialog[open]')) (anchor?.isConnected?anchor:compose.current)?.focus({preventScroll:true})
    })
  }
  const hour = new Date().getHours()
  const greeting = hour < 6 ? ui("夜深了") : hour < 11 ? ui("早上好") : hour < 14 ? ui("中午好") : hour < 18 ? ui("下午好") : ui("晚上好")
  async function useSkill(chosen:Skill) {
    if(chosen.id==='map-project'&&!state.workspace) {
      if(!await act({type:'workspace'})||!(await api.state()).workspace) return
    }
    setPage('chat');setSkill(chosen);setAddMenu(false)
    if(chosen.id==='map-project'&&!text.trim()) setText(ui("梳理项目结构，更新项目知识图谱与组件说明。"))
    requestAnimationFrame(()=>compose.current?.focus())
  }
  async function addFiles(promise:Promise<Attachment[]>) {
    setAddMenu(false)
    try{const list=await promise
      if(list.length+attachments.length>12||[...list,...attachments].reduce((sum,a)=>sum+a.size,0)>12*1024*1024) throw new Error(ui("每轮最多 12 个附件，合计 12 MiB"))
      setAttachments(old=>[...old,...list])
    }catch(e){setNotice((e as Error).message)}
  }
  async function openLibrary(target:'graph'|'tree') {
    if(!state.workspace && (!await act({type:'workspace'})||!(await api.state()).workspace)) return
    if(target==='tree'&&tree){setTree(false);return}
    if(target==='graph'&&drawer==='graph'){setDrawer(undefined);return}
    if(await readLibrary()){if(target==='tree')setTree(true);else {setDrawer('graph');setTree(false)}}
  }
  async function preview(path:string) {
    const epoch=libraryEpoch.current
    try{const content=await api.readNote(path);if(epoch===libraryEpoch.current){setFile({path,text:content});setDrawer('file')}}
    catch(e){setNotice((e as Error).message)}
  }
  async function openSource(url:string) {
    if(!/^https?:\/\//i.test(url)) return
    setBrowserPage(undefined);setTree(false);setDrawer('browser')
    try{await api.browser({type:'go',url})}catch(e){setNotice((e as Error).message)}
  }
  const editor = <div className={'composer-frame'+(drag?' drop-target':'')}
    onDragOver={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();setDrag(true)}}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node))setDrag(false)}}
    onDrop={e=>{e.preventDefault();setDrag(false);if(e.dataTransfer.files.length)void addFiles(api.dropped(Array.from(e.dataTransfer.files)))}}
    onPaste={e=>{if(e.clipboardData.files.length){e.preventDefault();void addFiles(api.dropped(Array.from(e.clipboardData.files)))}}}>
    {(skill||attachments.length>0)&&<div className="attachment-strip">{skill&&<button title={ui("移除 Skill")} onClick={()=>setSkill(undefined)}><Layers/>{skill.name}<X/></button>}
      {attachments.map(a=><button key={a.id} title={ui("移除 ")+a.name} onClick={()=>setAttachments(attachments.filter(f=>f.id!==a.id))}>{a.kind==='image'?<ImageIcon/>:<Paperclip/>}{a.name}<X/></button>)}</div>}
    <textarea ref={compose} aria-label={ui("给 knomi 发消息")} placeholder={ui("给 knomi 发消息…")} value={text} maxLength={32000}
      onChange={e => setText(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 &&
          (state.settings.sendKey==='enter'||e.ctrlKey||e.metaKey)) { e.preventDefault(); void send() }
      }}/>
    <div className="composer-tools"><div className="add-wrap"><IconButton label={ui("添加文件或 Skill")} disabled={busy} onClick={()=>{setAddMenu(!addMenu);showModels(false)}}><Plus size={17}/></IconButton>
      {addMenu&&<><button className="menu-dismiss" aria-label={ui("收起添加菜单")} onClick={()=>setAddMenu(false)}/><div className="model-menu add-menu">
      <button onClick={()=>void addFiles(api.pick('files'))}><Paperclip/>{ui("添加文件")}</button><button onClick={()=>void addFiles(api.pick('folder'))}><FolderOpen/>{ui("添加文件夹")}</button><hr/>
      {state.skills.map(sk=><button key={sk.id} onClick={()=>void useSkill(sk)}><Layers/>{sk.name}</button>)}</div></>}</div>
      <div className="workspace-chip"><button type="button" className="folder-picker" disabled={busy} onClick={() => void act({ type: 'workspace' })} title={state.workspace || ui("选择工作区")}>
        <FolderOpen size={16}/><span>{state.workspace ? leaf(state.workspace)||state.workspace : ui("选择工作区")}</span></button>
        {!state.selected&&state.workspace&&<IconButton label={ui('解除项目关联')} className="workspace-clear" disabled={busy} onClick={()=>void act({type:'detach'})}><X size={13}/></IconButton>}
      </div>
      <label className="permission-picker"><ShieldCheck size={14}/><select aria-label={ui("执行权限")} value={s.permission} disabled={busy} onChange={e=>void act({type:'permission',value:e.target.value as Permission})}>
        {Object.entries(permissionNames).map(([v,n])=><option key={v} value={v}>{ui(n)}</option>)}</select></label>
      <div className="model-cluster"><ContextMeter state={s}/><div className="model-wrap"><button className="model-picker" aria-label={ui("选择模型")} aria-expanded={models} disabled={busy} onClick={() => {showModels(!models);setAddMenu(false)}}>
        <Waypoints size={15}/>{currentModel}<ChevronDown size={13}/></button>
        {models && <><button className="menu-dismiss" aria-label={ui("收起模型列表")} onClick={() => showModels(false)}/><div className="model-menu">
          {[{ id: 'demo',model: ui("本地演示") },...state.models].map(m => <button key={m.id} onClick={async () => {
            if (await act({ type: 'model',id: m.id })) showModels(false)
          }}><span>{m.model}</span>{m.id === state.model && <Check size={14}/>}</button>)}
          <hr/><button onClick={() => popup('models')}><Settings2 size={14}/>{ui("模型设置")}</button>
        </div></>}</div></div>
      {state.busy ? <IconButton label={ui("停止生成")} className="send" onClick={() => void act({ type: 'cancel' })}><Square size={16} fill="currentColor"/></IconButton>
        : <IconButton label={ui("发送")} className="send" disabled={(!text.trim()&&!attachments.length&&!skill) || sending} onClick={() => void send()}><ArrowUp size={18}/></IconButton>}
    </div></div>
  const shortcuts=<div className="shortcut-wrap">{tree&&library&&!s.collapsedTools&&<FileNavigator view={library} open={p=>void preview(p)} act={act} refresh={()=>void readLibrary()} close={()=>setTree(false)}/>}
    <div className="starters persistent-tools">{!s.collapsedTools&&<>
      <button disabled={busy} onClick={()=>void useSkill(state.skills.find(sk=>sk.id==='map-project')!)}><FolderTree/>{ui("梳理项目结构")}</button>
      <button aria-expanded={drawer==='graph'} onClick={()=>void openLibrary('graph')}><FileCode2/>{ui("项目知识图谱")}</button>
      <button aria-expanded={tree} onClick={()=>void openLibrary('tree')}><FolderArchive/>{ui("项目附加文件")}</button>
      <button onClick={()=>void act({type:'browser'})}><Globe/>{ui("浏览器")}</button>
      <button disabled={busy} onClick={()=>setPage('plugins')}><Plug/>{ui("插件")}{activePlugins.length ? ` (${activePlugins.length})` : ''}</button>
      <button disabled={busy} onClick={()=>popup('models')}><Settings2/>{ui("配置模型")}</button></>}
      <IconButton label={s.collapsedTools?ui("展开快捷工具"):ui("折叠快捷工具")} aria-expanded={!s.collapsedTools} onClick={()=>{setTree(false);void act({type:'collapseTools',value:!s.collapsedTools})}}>{s.collapsedTools?<PanelBottomOpen/>:<PanelBottomClose/>}</IconButton>
    </div></div>
  const displayNotice=appMessage(language,notice)
  const downloadMessage=(id:string)=>void act({type:'export',scope:'message',message:id,format:'md'})
  function bubble(m:Snapshot['messages'][number]) {
    return <article key={m.id} className={'message ' + m.role} data-role={m.role}>
      <div className="speaker">{m.role==='assistant'?<><Waypoints size={16}/><b>knomi</b></>:<><span className="you-dot"/><b>{state.profile.name}</b></>}</div>
      {(m.skill||m.attachments?.length)?<div className="message-files">{m.skill&&<span><Layers/>{m.skill}</span>}{m.attachments?.map(a=><span key={a.id}><Paperclip/>{a.name}</span>)}</div>:null}
      <div className="prose">{m.role==='user'?<p className="literal">{m.text}</p>:m.text?
        <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{img:({alt})=><span>{alt}</span>,a:({children,href})=>href&&/^https?:\/\//i.test(href)?<a href={href} title={href} onClick={e=>{e.preventDefault();void openSource(href)}}>{children}</a>:<span>{children}</span>}}>{m.text}</ReactMarkdown>:
        <span className="thinking">{ui('正在生成…')}</span>}</div>
      <div className="message-actions">{m.state!=='done'&&<small>{ui(m.state==='error'?'请求失败':'已中断')}</small>}
        <IconButton label={ui('复制消息')} onClick={()=>void navigator.clipboard.writeText(m.text).then(()=>setNotice(ui('已复制')),()=>setNotice(ui('无法访问剪贴板')))}><Copy size={13}/></IconButton>
        <IconButton label={ui('导出此消息')} disabled={busy} onClick={()=>downloadMessage(m.id)}><ArrowDownToLine size={14}/></IconButton>
        {m.role==='assistant'&&<IconButton label={ui('分支到新聊天')} disabled={busy||!!state.liveTurns[m.turn]}
          onClick={()=>void act({type:'branchSession',target:{owner:state.profile.id,id:state.selected},message:m.id})}>
          <GitBranch size={14}/>
        </IconButton>}
      </div>
    </article>
  }
  return <LanguageContext.Provider value={language}><div className={'shell' + (collapsed ? ' collapsed' : '')+(panes.dragging?' resizing':'')} style={panes.style}>
    {!collapsed && <aside>
      <div className="window-space"/><div className="brand"><Waypoints strokeWidth={2.1}/><span className="wordmark">knomi</span></div>
      <nav><button disabled={busy} className={!selected&&page==='chat' ? 'active' : ''} onClick={() => void newChat()}><Plus/>{ui("新对话")}</button>
        <button disabled={busy} onClick={() => popup('search')}><Search/>{ui("搜索会话")}</button>
        <button disabled={busy} onClick={() => popup('workspace')}><FolderClosed/>{ui("工作区")}</button>
        <button disabled={busy} onClick={() => popup('memory')}><BookOpen/>{ui("记忆")}</button>
        <button className={page==='skills'?'active':''} onClick={()=>setPage(page==='skills'?'chat':'skills')}><Layers/>Skills</button>
        <button className={page==='plugins'?'active':''} onClick={()=>setPage(page==='plugins'?'chat':'plugins')}><Plug/>{ui("插件")}</button>
        <button className={page==='tasks'?'active':''} onClick={()=>setPage(page==='tasks'?'chat':'tasks')}><CalendarClock/>{ui("定时任务")}</button>
        <button disabled={busy} onClick={() => popup('data')}><Database/>{ui("聊天记录")}</button></nav>
      <div className="history"><button className="group-label" onClick={() => showPins(!pins)}>{ui("已置顶")}{pins ? <ChevronDown/> : <ChevronRight/>}</button>
        {pins && (s.sessions.some(c => c.pinned) ? s.sessions.filter(c => c.pinned).map(chat=>row(chat,false)) : <p className="empty-history">{ui("暂无置顶会话")}</p>)}
        <ProjectList key={s.profile.id} state={s} act={act} renderSession={chat=>row(chat,true)} expandedMenuId={rowMenu?.anchor.id}
          openMenu={m=>setRowMenu({...m,kind:'project'})} newChat={async path=>{
          if(!await act({type:'projectChat',path}))return
          const next=await api.state()
          if(!path&&next.selected===s.selected&&next.workspace===s.workspace)return
          setPage('chat');setText('');setSkill(undefined);setAttachments([])
        }}/>
        <button className="group-label recent" onClick={() => showRecent(!recent)}>{ui("最近对话")}{recent ? <ChevronDown/> : <ChevronRight/>}</button>
        {recent && (s.sessions.some(c => !c.pinned) ? s.sessions.filter(c => !c.pinned).map(chat=>row(chat,false)) : <p className="empty-history">{ui("暂无最近会话")}</p>)}
      </div>
      <div className="sidebar-foot"><button className="account" disabled={busy} aria-label={ui("切换账号")} onClick={() => popup('account')}>
        <span className="avatar">{Array.from(s.profile.name)[0]}</span><span><b>{s.profile.name}</b><small>{s.profile.id === 'me' ? ui("本地账号") : ui("账号档案")}</small></span><ChevronsUpDown size={13}/></button>
        <button className={'settings-entry'+(page==='settings'?' selected':'')} onClick={()=>settings('general')}><SlidersHorizontal size={15}/>{ui('设置')}</button></div>
      {panes.separator('sidebarWidth')}</aside>}
    <main className="main">
      <div className="toolbar"><IconButton label={collapsed ? ui("展开侧栏") : ui("收起侧栏")} onClick={() => collapse(!collapsed)}><PanelLeft size={17}/></IconButton>
        <button className="crumb" onClick={()=>setPage('chat')}>{collapsed ? 'knomi' : ui("工作台")}</button><ChevronRight size={12}/><span className="current-title">{page==='settings'?ui('设置'):page==='skills'?'Skills':page==='plugins'?ui("插件"):page==='tasks'?ui("定时任务"):selected?.title ?? ui("新对话")}</span>
        <div className="toolbar-end">{selected && <IconButton label={ui("导出当前会话")} disabled={busy} onClick={() => void act({ type: 'export',scope: 'session',format: 'md' })}><ArrowDownToLine size={17}/></IconButton>}
        <IconButton label={ui("打开模型设置")} disabled={busy} onClick={() => popup('models')}><Settings2 size={17}/></IconButton></div></div>
      {page==='settings'?<SettingsPage state={s} act={act} tab={settingsTab} setTab={tab=>{setSettingsTab(tab);setModelShortcut(false)}} close={()=>setPage('chat')} onModelSaved={()=>{if(modelShortcut)setPage('chat')}}/>:
       page==='skills'?<SkillsPage state={s} act={act} useSkill={sk=>void useSkill(sk)}/>:page==='plugins'?<PluginsPage state={s} act={act}/>:page==='tasks'?<TasksPage state={s} act={act} open={async id=>{if(await act({type:'open',id}))setPage('chat')}}/>:
      <div className={'workbench'+(drawer?' with-inspector':'')}><div className="chat-column">{!selected ? <section className="welcome"><div className="welcome-inner">
        <div className="greeting"><Mark large/><h1>{greeting}{language==='en'?', ':'，'}<span>{s.profile.name}</span></h1></div>
        {editor}{shortcuts}
      </div></section> : <>
        <section className="conversation" ref={scroll} onScroll={e => {
          const el = e.currentTarget; stayAtEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
        }} aria-label={ui("对话消息")}><div className="transcript">
          {groupTurns(s.messages).map(turn=>{
            const live=s.liveTurns[turn.id]
            return <Fragment key={turn.id}>{turn.users.map(bubble)}
              <TurnProgress steps={turn.steps} active={!!live} preview={live?.preview} download={downloadMessage}/>
              {turn.answers.filter(m=>!live||m.text||(!live.preview&&!turn.steps.length)).map(bubble)}</Fragment>
          })}</div></section><section className="bottom-compose">{editor}{shortcuts}</section>
      </>}</div>{drawer&&(drawer==='browser'||library)&&panes.separator('detailWidth')}{drawer==='browser'?<BrowserPane page={browserPage} setPage={setBrowserPage} covered={!!panel||!!chatDialog||!!rowMenu||!!s.approval||models||addMenu||tree||panes.dragging} zoom={s.settings.zoom}
        close={()=>setDrawer(undefined)} report={setNotice}/>:drawer&&library&&<Inspector view={library} file={drawer==='file'?file:undefined} close={()=>setDrawer(undefined)}/>}</div>}
    </main>
    {panel && <Panels key={panel} panel={panel} state={s} act={act} close={() => setPanel(undefined)} notice={displayNotice}/>}
    {rowMenu && rowMenu.target.owner===s.profile.id && !chatDialog && !panel && !s.approval && (rowMenu.kind==='chat'?
      <SessionMenu menu={rowMenu} running={runningChat(rowMenu.target.id)} close={closeRowMenu} choose={operation=>{
        setNotice('');setChatDialog({kind:'chat',operation,target:rowMenu.target,anchor:rowMenu.anchor});closeRowMenu()
      }}/>:<ProjectActionMenu menu={rowMenu} running={runningProject(rowMenu.target.path)} close={closeRowMenu} choose={operation=>{
        setNotice('');setChatDialog({kind:'project',operation,target:rowMenu.target,anchor:rowMenu.anchor});closeRowMenu()
      }}/>)}
    {chatDialog?.kind==='chat' && dialogChat && <SessionDialog key={chatDialog.operation+':'+chatDialog.target.id} dialog={chatDialog} chat={dialogChat}
      running={runningChat(dialogChat.id)} notice={displayNotice} act={act} close={closeChatDialog}/>}
    {chatDialog?.kind==='project'&&chatDialog.target.owner===s.profile.id&&s.projects.includes(chatDialog.target.path)&&
      <ProjectDialog key={chatDialog.operation+':'+chatDialog.target.path} dialog={chatDialog} state={s} running={runningProject(chatDialog.target.path)} notice={displayNotice} act={act} close={closeChatDialog}/>}
    {s.approval && <Modal title={ui("确认文件修改")} close={() => void act({ type: 'approve',id: s.approval!.id,allow: false })}>
      <h3><Code2/>{s.approval.path}</h3>
      {s.approval.before !== null && <><h4>{ui("原内容")}</h4><pre className="diff old">{s.approval.before}</pre></>}
      <h4>{s.approval.before === null ? ui("新建文件") : ui("修改后")}</h4><pre className="diff added">{s.approval.after}</pre>
      <footer><button className="secondary" onClick={() => void act({ type: 'approve',id: s.approval!.id,allow: false })}>{ui("拒绝修改")}</button>
        <button className="primary" onClick={() => void act({ type: 'approve',id: s.approval!.id,allow: true })}><Check/>{ui("允许写入")}</button></footer>
    </Modal>}
    {notice && !panel && !chatDialog && <div className="toast" role="status">{displayNotice}<IconButton label={ui("关闭通知")} onClick={() => setNotice('')}><X size={13}/></IconButton></div>}
  </div></LanguageContext.Provider>
}
createRoot(document.getElementById('root')!).render(<App/>)
