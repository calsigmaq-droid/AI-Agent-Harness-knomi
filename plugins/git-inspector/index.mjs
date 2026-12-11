import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const sdkUrl = process.env.KNOMI_PLUGIN_SDK || new URL('../../dist/plugin-sdk.js', import.meta.url).href
const { definePlugin, servePlugin } = await import(sdkUrl)

function assertSafeArg(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少有效的 ${label}`)
  if (value.startsWith('-') || value.includes('\0') || value.includes('..')) {
    throw new Error(`${label} 包含不允许的字符`)
  }
  return value.trim()
}

async function runGit(cwd, args) {
  if (!cwd) throw new Error('请先在宿主中选择一个 Git 工作区')
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15000
    })
    return stdout
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : ''
    throw new Error(stderr || (err instanceof Error ? err.message : String(err)))
  }
}

async function parseStatus(cwd, includeUntracked) {
  const args = ['status', '--porcelain=v1', '-b', includeUntracked ? '--untracked-files=normal' : '--untracked-files=no']
  const out = await runGit(cwd, args)
  const lines = out.split(/\r?\n/).filter(Boolean)
  const branchLine = lines[0]?.startsWith('## ') ? lines[0].slice(3) : 'unknown'
  const staged = []
  const unstaged = []
  const untracked = []
  for (const line of lines.slice(1)) {
    const x = line[0]
    const y = line[1]
    const file = line.slice(3)
    if (x === '?' && y === '?') untracked.push(file)
    else {
      if (x && x !== ' ') staged.push(`${x} ${file}`)
      if (y && y !== ' ') unstaged.push(`${y} ${file}`)
    }
  }
  return { branch: branchLine, staged, unstaged, untracked }
}

const plugin = definePlugin({
  async prompt(ctx) {
    if (!ctx.workspace) return undefined
    try {
      const branch = (await runGit(ctx.workspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
      const base = String(ctx.config.defaultBaseBranch || 'main')
      return `Workspace is a Git repository on branch "${branch}" (default base "${base}"). Use git-inspector tools (git_status, git_diff, git_log, git_blame_range) whenever Git history or diffs are needed.`
    } catch {
      return undefined
    }
  },

  tools: {
    git_status: {
      description: 'Inspect current Git branch, staged changes, unstaged changes and untracked files.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      async handler(_args, ctx) {
        const includeUntracked = ctx.config.includeUntracked !== false
        const status = await parseStatus(ctx.workspace, includeUntracked)
        await ctx.host.log('info', `git_status on branch ${status.branch}`)
        return status
      }
    },

    git_diff: {
      description: 'Read a Git diff for working tree, staged changes, or against a reference/range.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['working', 'staged', 'range'], description: 'Diff scope, default working' },
          ref: { type: 'string', description: 'Commit or branch reference when target is range (e.g. main..HEAD)' },
          path: { type: 'string', description: 'Optional relative file path filter' }
        },
        additionalProperties: false
      },
      async handler(args, ctx) {
        const target = typeof args.target === 'string' ? args.target : 'working'
        const maxChars = Number(ctx.config.maxDiffChars || 12000)
        const gitArgs = ['diff', '--no-color']
        if (target === 'staged') gitArgs.push('--cached')
        else if (target === 'range') {
          const ref = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : `${ctx.config.defaultBaseBranch || 'main'}..HEAD`
          if (ref.startsWith('-') || ref.includes('\0')) throw new Error('无效的 ref 参数')
          gitArgs.push(ref)
        }
        if (typeof args.path === 'string' && args.path.trim()) {
          gitArgs.push('--', assertSafeArg(args.path, 'path'))
        }
        const diff = await runGit(ctx.workspace, gitArgs)
        if (!diff.trim()) return '当前范围没有代码差异。'
        if (diff.length <= maxChars) return diff
        return diff.slice(0, maxChars) + `\n\n…（输出已按配置截断，共 ${diff.length} 字符，上限 ${maxChars} 字符）`
      }
    },

    git_log: {
      description: 'List recent Git commits with hash, date, author and subject.',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'integer', minimum: 1, maximum: 100, description: 'Number of commits to return' },
          path: { type: 'string', description: 'Optional relative file path filter' },
          author: { type: 'string', description: 'Optional author filter' }
        },
        additionalProperties: false
      },
      async handler(args, ctx) {
        const maxCommits = Number(ctx.config.maxCommits || 20)
        const requested = typeof args.count === 'number' && Number.isInteger(args.count) ? args.count : maxCommits
        const limit = Math.max(1, Math.min(requested, maxCommits))
        const gitArgs = ['log', `-n`, String(limit), '--pretty=format:%h\t%cs\t%an\t%s']
        if (typeof args.author === 'string' && args.author.trim()) {
          gitArgs.push(`--author=${assertSafeArg(args.author, 'author')}`)
        }
        if (typeof args.path === 'string' && args.path.trim()) {
          gitArgs.push('--', assertSafeArg(args.path, 'path'))
        }
        const out = await runGit(ctx.workspace, gitArgs)
        const commits = out
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [hash, date, author, ...rest] = line.split('\t')
            return { hash, date, author, subject: rest.join('\t') }
          })
        return { count: commits.length, maxConfigured: maxCommits, commits }
      }
    },

    git_blame_range: {
      description: 'Inspect commit attribution for a line range in a tracked file.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Relative path to tracked file' },
          startLine: { type: 'integer', minimum: 1, description: 'Start line (default 1)' },
          endLine: { type: 'integer', minimum: 1, description: 'End line (default startLine + 39)' }
        },
        additionalProperties: false
      },
      async handler(args, ctx) {
        const filePath = assertSafeArg(args.path, 'path')
        const start = Number.isInteger(args.startLine) && args.startLine >= 1 ? args.startLine : 1
        const end = Number.isInteger(args.endLine) && args.endLine >= start ? Math.min(args.endLine, start + 120) : start + 39
        return await runGit(ctx.workspace, ['blame', '-L', `${start},${end}`, '--date=short', '--', filePath])
      }
    }
  },

  commands: {
    'change-brief': {
      title: '生成分支变更摘要',
      description: '汇总当前分支工作区状态、改动统计以及最近提交记录，输出 Markdown 报告。',
      requiresWorkspace: true,
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'integer', minimum: 1, maximum: 50 }
        }
      },
      async handler(args, ctx) {
        const status = await parseStatus(ctx.workspace, ctx.config.includeUntracked !== false)
        const maxCommits = Number(ctx.config.maxCommits || 20)
        const limit = Math.min(typeof args.count === 'number' ? args.count : Math.min(10, maxCommits), maxCommits)
        const logOut = await runGit(ctx.workspace, ['log', `-n`, String(limit), '--pretty=format:- `%h` (%cs · %an) %s'])
        const diffStat = (await runGit(ctx.workspace, ['diff', '--stat'])).trim()
        const lines = [
          `# Git 变更摘要`,
          '',
          `- 当前分支：\`${status.branch}\``,
          `- 默认基准分支：\`${String(ctx.config.defaultBaseBranch || 'main')}\``,
          `- 暂存改动：${status.staged.length} 项`,
          `- 未暂存改动：${status.unstaged.length} 项`,
          `- 未跟踪文件：${status.untracked.length} 项`,
          ''
        ]
        if (status.staged.length || status.unstaged.length || status.untracked.length) {
          lines.push('## 工作区文件列表', '')
          for (const f of status.staged) lines.push(`- [staged] \`${f}\``)
          for (const f of status.unstaged) lines.push(`- [unstaged] \`${f}\``)
          for (const f of status.untracked) lines.push(`- [untracked] \`${f}\``)
          lines.push('')
        }
        if (diffStat) {
          lines.push('## 未暂存 Diff 统计', '', '```text', diffStat, '```', '')
        }
        lines.push(`## 最近 ${limit} 条提交`, '', logOut || '_暂无提交记录_')
        return lines.join('\n')
      }
    }
  }
})

servePlugin(plugin)
