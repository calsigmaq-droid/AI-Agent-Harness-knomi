import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Archive, Message, Profile, Session, Transcript } from './types.js'
import type { ContextInfo } from './features.js'
import { AGENT_ID } from './types.js'

export type HistoryScope = 'device' | 'account' | 'session' | 'message'
export type ImportMode = 'merge' | 'copy' | 'restore'
export interface ImportCount { sessions: number; messages: number; skipped: number }

export class Store {
  private readonly db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(
        owner TEXT REFERENCES profiles(id), id TEXT, title TEXT NOT NULL, model TEXT NOT NULL,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, pinned INTEGER DEFAULT 0,
        PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS messages(
        owner TEXT, session TEXT, id TEXT, turn TEXT NOT NULL, started INTEGER NOT NULL,
        position INTEGER NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL, text TEXT NOT NULL,
        extras TEXT NOT NULL DEFAULT '{}', reply_context TEXT,
        PRIMARY KEY(owner,session,id), FOREIGN KEY(owner,session) REFERENCES sessions(owner,id));
      CREATE INDEX IF NOT EXISTS message_order ON messages(owner,session,started,turn,position);
      CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memories(owner TEXT, workspace TEXT, text TEXT NOT NULL, PRIMARY KEY(owner,workspace));
      INSERT OR IGNORE INTO profiles VALUES ('me','me');
    `)
    const columns = this.db.prepare('PRAGMA table_info(messages)').all()
    if (!columns.some(c => c.name === 'extras')) this.db.exec("ALTER TABLE messages ADD COLUMN extras TEXT NOT NULL DEFAULT '{}'")
    if (!columns.some(c => c.name === 'reply_context')) this.transaction(() => {
      // Older databases kept only the latest context for each chat.
      this.db.exec(`
        ALTER TABLE messages ADD COLUMN reply_context TEXT;
        UPDATE messages AS m SET reply_context=p.value FROM sessions AS s
        JOIN preferences AS p ON p.key='context/' || s.owner || '/' || s.id
        WHERE m.role='assistant' AND m.rowid=(
          SELECT rowid FROM messages WHERE owner=s.owner AND session=s.id
          ORDER BY started DESC,turn DESC,position DESC,at DESC,id DESC LIMIT 1
        );
      `)
    })
    // Previous versions shared the draft workspace key with a possible imported session ID "draft".
    if (this.pref('migration/draftWorkspace/v1') !== '1') this.transaction(() => {
      this.db.exec(`
        INSERT OR IGNORE INTO preferences(key,value)
        SELECT 'draftWorkspace/' || p.id, w.value FROM profiles p
        JOIN preferences w ON w.key = 'workspace/' || p.id || '/draft';
        DELETE FROM preferences WHERE key IN (
          SELECT 'workspace/' || p.id || '/draft' FROM profiles p
          WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.owner=p.id AND s.id='draft')
        );
      `)
      this.setPref('migration/draftWorkspace/v1','1')
    })
  }

  close() { this.db.close() }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  profiles(): Profile[] {
    return this.db.prepare("SELECT id,name FROM profiles ORDER BY id != 'me',name,id").all() as unknown as Profile[]
  }

  addProfile(profile: Profile) {
    this.db.prepare('INSERT OR IGNORE INTO profiles(id,name) VALUES(?,?)').run(profile.id,profile.name)
  }

  pref(key: string, fallback = ''): string {
    return this.db.prepare('SELECT value FROM preferences WHERE key=?').get(key)?.value as string ?? fallback
  }

  setPref(key: string, value: string) {
    this.db.prepare('INSERT INTO preferences VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value)
  }

  sessions(owner: string): (Session & { pinned: number })[] {
    return this.db.prepare('SELECT id,title,model,created,updated,pinned FROM sessions WHERE owner=? ORDER BY updated DESC,id')
      .all(owner) as unknown as (Session & { pinned: number })[]
  }

  navigationSessions(owner: string): (Session & { pinned:number; workspace:string })[] {
    return this.db.prepare(`SELECT s.id,s.title,s.model,s.created,s.updated,s.pinned,coalesce(p.value,'') AS workspace
      FROM sessions s LEFT JOIN preferences p ON p.key='workspace/' || s.owner || '/' || s.id
      WHERE s.owner=? ORDER BY s.updated DESC,s.id`).all(owner) as unknown as (Session & { pinned:number; workspace:string })[]
  }

  session(owner: string, id: string): Session | undefined {
    return this.db.prepare('SELECT id,title,model,created,updated FROM sessions WHERE owner=? AND id=?')
      .get(owner,id) as unknown as Session | undefined
  }

  search(owner: string, term: string) {
    return this.db.prepare(`SELECT s.id FROM sessions s WHERE s.owner=? AND
      (instr(lower(s.title),lower(?)) OR EXISTS (SELECT 1 FROM messages m WHERE
      m.owner=s.owner AND m.session=s.id AND instr(lower(m.text),lower(?)))) ORDER BY s.updated DESC`)
      .all(owner,term,term).map(r => String(r.id))
  }

  private insertSession(owner: string, s: Session) {
    this.db.prepare('INSERT INTO sessions(owner,id,title,model,created,updated) VALUES(?,?,?,?,?,?)')
      .run(owner,s.id,s.title,s.model,s.created,s.updated)
  }

  createSession(owner: string, title: string, model: string): Session {
    const now = Date.now()
    const session = { id: randomUUID(), title, model, created: now, updated: now }
    this.insertSession(owner,session)
    return session
  }

  branchSession(owner: string, source: Session, messageId: string, title: string) {
    this.transaction(() => {
      const end = this.db.prepare(`SELECT started,turn,position,at,id,reply_context FROM messages
        WHERE owner=? AND session=? AND id=? AND role='assistant'`).get(owner, source.id, messageId)
      if (!end) throw new Error('找不到所选消息')
      const branch = this.createSession(owner, title, source.model)
      // Use the transcript's ordering and preserve IDs so archived tool references still resolve.
      this.db.prepare(`INSERT INTO messages(owner,session,id,turn,started,position,at,role,state,text,extras,reply_context)
        SELECT owner,?,id,turn,started,position,at,role,state,text,extras,reply_context FROM messages
        WHERE owner=? AND session=? AND (started,turn,position,at,id) <= (?,?,?,?,?)`)
        .run(branch.id, owner, source.id, end.started, end.turn, end.position, end.at, end.id)
      const copyPref = this.db.prepare('INSERT INTO preferences(key,value) SELECT ?,value FROM preferences WHERE key=?')
      for (const kind of ['workspace', 'permission']) {
        const prefix = kind + '/' + owner + '/'
        copyPref.run(prefix + branch.id, prefix + source.id)
      }
      if (typeof end.reply_context === 'string') this.setPref('context/' + owner + '/' + branch.id, end.reply_context)
      this.setPref('selected/' + owner, branch.id)
    })
  }

  pin(owner: string, id: string) {
    this.db.prepare('UPDATE sessions SET pinned=1-pinned WHERE owner=? AND id=?').run(owner,id)
  }

  renameSession(owner: string, id: string, rawTitle: string) {
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
    if (!title) throw new Error('请输入会话名称')
    const result = this.db.prepare('UPDATE sessions SET title=? WHERE owner=? AND id=?').run(title, owner, id)
    if (!result.changes) throw new Error('未找到会话')
  }

  // The caller includes these rows and any scheduled-task reference in the same transaction.
  deleteSessionRows(owner: string, id: string) {
    this.db.prepare('DELETE FROM messages WHERE owner=? AND session=?').run(owner, id)
    const result = this.db.prepare('DELETE FROM sessions WHERE owner=? AND id=?').run(owner, id)
    if (!result.changes) throw new Error('未找到会话')
    this.db.prepare('DELETE FROM preferences WHERE key IN (?,?,?)').run(
      'workspace/' + owner + '/' + id, 'permission/' + owner + '/' + id, 'context/' + owner + '/' + id
    )
    this.db.prepare("UPDATE preferences SET value='' WHERE key=? AND value=?").run('selected/' + owner, id)
  }

  selectModel(owner: string, id: string, model: string) {
    this.db.prepare('UPDATE sessions SET model=? WHERE owner=? AND id=?').run(model,owner,id)
  }

  messages(owner: string, id: string, projection:'transcript'|'model'='transcript'): Message[] {
    const text=projection==='model'?"CASE WHEN role='tool' THEN substr(substr(text,1,240),1,instr(substr(text,1,240)||char(10),char(10))-1) ELSE text END":'text'
    const filter=projection==='model'?" AND (role!='tool' OR json_extract(extras,'$.activity') IS NULL)":''
    return this.db.prepare(`SELECT id,turn,started,position,at,role,state,${text} AS text,extras FROM messages WHERE owner=? AND session=?${filter} ORDER BY started,turn,position,at,id`)
      .all(owner,id).map(({extras,...row})=>({...row,...JSON.parse(String(extras))})) as Message[]
  }

  saveReplyContext(owner: string, session: string, reply: string, context: ContextInfo) {
    const snapshot = JSON.stringify(context)
    this.transaction(() => {
      this.db.prepare('UPDATE messages SET reply_context=? WHERE owner=? AND session=? AND id=?')
        .run(snapshot, owner, session, reply)
      this.setPref('context/' + owner + '/' + session, snapshot)
    })
  }

  putMessage(owner: string, session: string, m: Message) {
    this.db.prepare(`INSERT INTO messages(owner,session,id,turn,started,position,at,role,state,text,extras) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(owner,session,id) DO UPDATE SET state=excluded.state,text=excluded.text`)
      .run(owner,session,m.id,m.turn,m.started,m.position,m.at,m.role,m.state,m.text,JSON.stringify({attachments:m.attachments,skill:m.skill,activity:m.activity}))
    this.db.prepare('UPDATE sessions SET updated=MAX(updated,?) WHERE owner=? AND id=?').run(m.at,owner,session)
  }

  memory(owner: string, workspace: string) {
    return this.db.prepare('SELECT text FROM memories WHERE owner=? AND workspace=?').get(owner,workspace)?.text as string ?? ''
  }

  toolResult(owner:string,session:string,input:unknown) {
    if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('无效的工具记录查询')
    const {ref,query='',offset=0,limit}=input as {ref?:string;query?:string;offset?:number;limit?:number}
    const cap=ref?16000:16
    const take=limit??(ref?6000:8)
    if((ref!==undefined&&(typeof ref!=='string'||!ref||ref.length>180||query!==''))||typeof query!=='string'||query.length>240||
      !Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(take)||take<1||take>cap)throw new Error('无效的工具记录查询')
    const scope="owner=? AND session=? AND role='tool' AND json_extract(extras,'$.activity') IS NULL"
    if(ref){
      const row=this.db.prepare('SELECT text FROM messages WHERE '+scope+' AND id=?').get(owner,session,ref)
      if(!row)throw new Error('找不到这条工具记录')
      const trace=String(row.text),split=trace.indexOf('\n'),output=split<0?trace:trace.slice(split+1)
      if(offset>output.length)throw new Error('无效的工具记录查询')
      let end=Math.min(output.length,offset+take)
      // Keep an emoji intact on advertised page boundaries.
      if(end<output.length&&end>offset&&/[\uD800-\uDBFF]/.test(output.charAt(end-1)))end++
      return JSON.stringify({ref,label:trace.slice(0,split<0?240:Math.min(split,240)),total:output.length,offset,
        nextOffset:end<output.length?end:null,text:output.slice(offset,end)})
    }
    const rows=this.db.prepare(`SELECT id AS ref,substr(text,1,min(240,instr(text||char(10),char(10))-1)) AS label
      FROM messages WHERE ${scope} AND text NOT GLOB 'read_tool_result*' AND (?='' OR instr(lower(text),lower(?)))
      ORDER BY started DESC,turn DESC,position DESC,id LIMIT ? OFFSET ?`).all(owner,session,query,query,take+1,offset)
    return JSON.stringify({results:rows.slice(0,take),offset,nextOffset:rows.length>take?offset+take:null})
  }

  saveMemory(owner: string, workspace: string, text: string) {
    this.db.prepare('INSERT INTO memories VALUES(?,?,?) ON CONFLICT(owner,workspace) DO UPDATE SET text=excluded.text')
      .run(owner,workspace,text)
  }

  archive(owner: string, scope: HistoryScope, sessionId?: string, messageId?: string): Archive {
    const profiles = this.profiles().filter(p => scope === 'device' || p.id === owner)
    const groups = profiles.map(profile => {
      const sessions: Transcript[] = []
      for (const s of this.sessions(profile.id)) {
        if ((scope === 'session' || scope === 'message') && s.id !== sessionId) continue
        const { pinned: _pinned, ...metadata } = s
        const messages = this.messages(profile.id,s.id).filter(m => scope !== 'message' || m.id === messageId)
        if (scope === 'message' && !messages.length) throw new Error('找不到所选消息')
        sessions.push({ ...metadata, messages: messages.map(m => ({ ...m })) })
      }
      if ((scope === 'session' || scope === 'message') && !sessions.length) throw new Error('请先选择会话')
      return { profile: { ...profile }, sessions }
    })
    return { format: 'knomi.history', version: 1, agent: AGENT_ID, exported: Date.now(), profiles: groups }
  }

  import(data: Archive, target: string, mode: ImportMode): ImportCount {
    return this.transaction(() => {
      const count = { sessions: 0, messages: 0, skipped: 0 }
      for (const group of data.profiles) {
        const owner = mode === 'restore' ? group.profile.id : target
        if (mode === 'restore') this.addProfile(group.profile)
        for (const incoming of group.sessions) {
          const id = mode === 'copy' ? randomUUID() : incoming.id
          if (!this.session(owner,id)) {
            this.insertSession(owner,{ ...incoming, id })
            count.sessions++
          }
          const existing = new Map(this.messages(owner,id).map(m => [m.id,m]))
          for (const m of incoming.messages) {
            const previous = existing.get(m.id)
            if (previous) {
              if (JSON.stringify(previous.attachments??[])!==JSON.stringify(m.attachments??[]) || previous.skill!==m.skill || previous.activity!==m.activity || previous.text !== m.text || previous.role !== m.role || previous.state !== m.state ||
                  previous.turn !== m.turn || previous.position !== m.position || previous.started !== m.started || previous.at !== m.at) {
                throw new Error('相同消息 ID 的内容有差异。请用「导入为独立副本」保留两个版本。')
              }
              count.skipped++
            } else {
              this.putMessage(owner,id,m)
              existing.set(m.id,m)
              count.messages++
            }
          }
        }
      }
      return count
    })
  }
}
