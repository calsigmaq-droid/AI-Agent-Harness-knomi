import type { FileChange, Message, ModelConfig, Profile, Session } from './types.js'
import type { HistoryScope, ImportMode } from './store.js'
import type { Attachment,ContextInfo,LibraryView,Permission,Schedule,ScheduleInput,Skill } from './features.js'
import type {AppSettings} from './preferences.js'
import type {BrowserState, BrowserAction, DockBounds, PublicPage} from './web-types.js'
import type { BundledPluginCandidate, PluginRunResult, PluginSummary } from './plugin-types.js'

export interface Snapshot {
  profile: Profile
  profiles: Profile[]
  sessions: (Session & { pinned: number; workspace:string })[]
  settings: AppSettings
  projects: string[]
  projectAliases: Record<string,string>
  foldedProjects: string[]
  selected: string
  messages: Message[]
  workspace: string
  memory: string
  model: string
  models: (Omit<ModelConfig,'apiKey'> & { hasKey: boolean })[]
  configPath: string
  busy: boolean
  liveTurns: Record<string,{preview?:StepPreview}>
  permission:Permission
  collapsedTools:boolean
  skills:Skill[]
  plugins: PluginSummary[]
  bundledPlugins: BundledPluginCandidate[]
  schedules:Schedule[]
  context?:ContextInfo
  approval?: FileChange & { id: string }
}
export interface SessionTarget { owner: string; id: string }
export interface ProjectTarget { owner: string; path: string }
export type Command =
  | { type: 'new' | 'workspace' | 'detach' | 'cancel' }
  | { type:'settings'; patch:Partial<AppSettings> }
  | { type:'projectChat'; path?:string }
  | { type:'foldProject'; path:string }
  | { type:'renameProject'; target:ProjectTarget; name:string }
  | { type:'deleteProject'; target:ProjectTarget; confirmed:true; sessionIds:string[] }
  | { type: 'open' | 'pin' | 'model' | 'profile'; id: string }
  | { type: 'shareSession'; target: SessionTarget }
  | { type: 'branchSession'; target: SessionTarget; message: string }
  | { type: 'renameSession'; target: SessionTarget; title: string }
  | { type: 'deleteSession'; target: SessionTarget; confirmed: true }
  | { type: 'createProfile'; name: string }
  | { type: 'mergeMe'; target: string }
  | { type: 'memory'; text: string }
  | { type:'send';text:string; attachments?:Attachment[];skill?:string }
  | { type:'permission';value:Permission } | {type:'collapseTools';value:boolean}
  | { type:'installSkill'|'importFile'|'revealLibrary'|'browser' } | { type:'removeSkill';id:string }
  | { type: 'installPlugin'; path?: string; link?: boolean }
  | { type: 'uninstallPlugin'; id: string }
  | { type: 'togglePlugin'; id: string; enabled: boolean }
  | { type: 'configurePlugin'; id: string; config: Record<string, unknown> }
  | { type: 'reloadPlugins' }
  | { type:'saveSchedule';id?:string;task:ScheduleInput } | {type:'schedule';id:string;action:'run'|'delete'|'toggle'}
  | { type: 'saveModel'; config: ModelConfig }
  | { type: 'export'; scope: HistoryScope; message?: string; format: 'md' | 'json' }
  | { type: 'import'; mode: ImportMode }
  | { type: 'approve'; id: string; allow: boolean }

export interface StepPreview {text:string;reasoning:string}
export type DesktopEvent = { kind: 'refresh' } | { kind: 'draft'; session: string; id: string; text: string }
  | {kind:'preview';session:string;turn:string;preview?:StepPreview}
  | {kind:'context';session:string;context:ContextInfo}
  | {kind:'browserStatus';state:BrowserState} | {kind:'browserPage';page:PublicPage} | {kind:'showBrowser'}
export interface DesktopBridge {
  state(): Promise<Snapshot>
  act(command: Command): Promise<string | undefined>
  search(term: string): Promise<string[]>
  library():Promise<LibraryView>
  readNote(path:string):Promise<string>
  runPlugin(
    id: string,
    target: string,
    args?: Record<string, unknown>,
    kind?: 'command' | 'tool'
  ): Promise<PluginRunResult>
  pick(kind:'files'|'folder'):Promise<Attachment[]>
  dropped(files:File[]):Promise<Attachment[]>
  browser(action:BrowserAction):Promise<BrowserState>
  browserBounds(bounds:DockBounds|null):void
  subscribe(listener: (event: DesktopEvent) => void): () => void
}
declare global { interface Window { knomi: DesktopBridge } }
