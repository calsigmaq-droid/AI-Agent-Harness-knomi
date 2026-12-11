import { toolDefinitions } from './workspace.js'
export interface ToolDefinition {
  type: string
  function: { name: string; description: string; parameters: object }
}
const webDefinitions: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the public web for current information. Returns ranked titles, source URLs and snippets.',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: { query: { type: 'string' } },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_open',
      description: 'Open a public HTTP(S) document in the reader. Returns source URL, title, text and links.',
      parameters: {
        type: 'object',
        required: ['url'],
        properties: { url: { type: 'string' } },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_read',
      description:
        'Read the open public document, optionally from a character offset. Returns the next offset for longer pages.',
      parameters: {
        type: 'object',
        properties: { offset: { type: 'integer', minimum: 0 } },
        additionalProperties: false
      }
    }
  }
]
const recordLookup:ToolDefinition={type:'function',function:{
  name:'read_tool_result',
  description:'Find exact stored tool outputs in this chat. With ref, read a page (offset and limit in UTF-16 characters). Without ref, search output or tool/path by query and list matching record refs (offset and limit in records). Works after restart.',
  parameters:{type:'object',additionalProperties:false,properties:{ref:{type:'string'},query:{type:'string',description:'Optional search term for listing records.'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,description:'Read: defaults to 6000 characters, up to 16000. Search: defaults to 8 records, up to 16.'}}}
}}
export function offeredTools(
  workspace: boolean,
  web: boolean,
  lookup = false,
  pluginTools: ToolDefinition[] = []
): ToolDefinition[] {
  const base = [...(workspace ? toolDefinitions : []), ...(web ? webDefinitions : []), ...(lookup ? [recordLookup] : [])]
  const seen = new Set(base.map((t) => t.function.name))
  const extra = pluginTools.filter((t) => {
    if (seen.has(t.function.name)) return false
    seen.add(t.function.name)
    return true
  })
  return [...base, ...extra]
}
export type ToolSelection = boolean | ToolDefinition[]
export const resolveTools = (selection: ToolSelection): ToolDefinition[] =>
  typeof selection === 'boolean' ? (selection ? toolDefinitions : []) : selection
