const sdkUrl = process.env.KNOMI_PLUGIN_SDK || new URL('../../dist/plugin-sdk.js', import.meta.url).href
const { definePlugin, servePlugin } = await import(sdkUrl)

const BUILTIN_SECRET_RULES = [
  { id: 'aws-access-key', label: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'openai-style-key', label: 'API Secret Key (sk-...)', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'github-token', label: 'GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: 'private-key', label: 'PEM Private Key', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  {
    id: 'hardcoded-secret-assign',
    label: 'Hardcoded Secret Assignment',
    regex: /\b(?:api_?key|secret_?key|access_?token|password)\s*[:=]\s*['"][^'"\s]{12,}['"]/i
  }
]

function compileCustomRules(config) {
  const list = Array.isArray(config.forbiddenPatterns) ? config.forbiddenPatterns : []
  const compiled = []
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    try {
      compiled.push({ raw, regex: new RegExp(raw, 'm') })
    } catch {
      // ignore invalid user regex gracefully
    }
  }
  return compiled
}

function inspectText(text, config) {
  const issues = []
  const lines = text.split(/\r?\n/)
  const checkSecrets = config.blockSecretWrites !== false
  const customRules = compileCustomRules(config)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1
    if (checkSecrets) {
      for (const rule of BUILTIN_SECRET_RULES) {
        if (rule.regex.test(line)) {
          issues.push({ severity: 'critical', rule: rule.id, label: rule.label, line: lineNo })
        }
      }
    }
    for (const rule of customRules) {
      if (rule.regex.test(line)) {
        issues.push({ severity: 'warning', rule: `custom:${rule.raw}`, label: `命中禁用模式 ${rule.raw}`, line: lineNo })
      }
    }
  }
  return issues
}

function allowedExtensions(config) {
  const raw = typeof config.scanExtensions === 'string' ? config.scanExtensions : '.ts,.tsx,.js,.mjs,.py,.json,.md'
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
}

async function scanWorkspaceViaHost(ctx, maxFiles = 80) {
  if (!ctx.workspace) throw new Error('请先选择需要扫描的工作区')
  const exts = allowedExtensions(ctx.config)
  const sizeLimit = Number(ctx.config.maxFileSizeWarning || 20000)
  const queue = ['.']
  const visitedDirs = new Set()
  const scannedFiles = []
  const findings = []
  const todoMatches = []
  const oversized = []

  while (queue.length && scannedFiles.length < maxFiles) {
    const dir = queue.shift()
    if (visitedDirs.has(dir)) continue
    visitedDirs.add(dir)
    let listing = ''
    try {
      listing = await ctx.host.workspaceList(dir)
    } catch {
      continue
    }
    const entries = listing
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('…'))
    for (const entry of entries) {
      const isDir = entry.endsWith('/')
      const clean = isDir ? entry.slice(0, -1) : entry
      const relPath = dir === '.' ? clean : `${dir}/${clean}`
      if (isDir) {
        if (!['dist', 'build', 'coverage', '.next'].includes(clean)) queue.push(relPath)
        continue
      }
      if (scannedFiles.length >= maxFiles) break
      const dot = clean.lastIndexOf('.')
      const ext = dot >= 0 ? clean.slice(dot).toLowerCase() : ''
      if (exts.size && !exts.has(ext)) continue
      try {
        const content = await ctx.host.workspaceRead(relPath)
        scannedFiles.push(relPath)
        const byteLen = Buffer.byteLength(content, 'utf8')
        if (byteLen > sizeLimit) oversized.push({ path: relPath, bytes: byteLen })
        const fileIssues = inspectText(content, ctx.config)
        for (const issue of fileIssues) findings.push({ path: relPath, ...issue })
        const lines = content.split(/\r?\n/)
        lines.forEach((line, idx) => {
          if (/\b(?:TODO|FIXME|HACK)\b/.test(line)) {
            todoMatches.push({ path: relPath, line: idx + 1, excerpt: line.trim().slice(0, 120) })
          }
        })
      } catch {
        // skip binary or >64KiB files politely
      }
    }
  }
  await ctx.host.log('info', `Scanned ${scannedFiles.length} files, found ${findings.length} policy findings`)
  return {
    scannedCount: scannedFiles.length,
    findings,
    todoCount: todoMatches.length,
    todos: todoMatches.slice(0, 30),
    oversized
  }
}

const plugin = definePlugin({
  prompt(ctx) {
    const customCount = Array.isArray(ctx.config.forbiddenPatterns) ? ctx.config.forbiddenPatterns.length : 0
    const secretMode = ctx.config.blockSecretWrites !== false ? 'ON' : 'OFF'
    return `Code Guard policy engine is active (blockSecretWrites=${secretMode}, customForbiddenPatterns=${customCount}). Never write hardcoded secrets or forbidden patterns; use check_snippet or scan_workspace to audit code.`
  },

  hooks: {
    async beforeToolCall(payload, ctx) {
      if (payload.tool !== 'write_file') return { decision: 'allow' }
      const content = typeof payload.args?.content === 'string' ? payload.args.content : ''
      const targetPath = typeof payload.args?.path === 'string' ? payload.args.path : 'unknown'
      const issues = inspectText(content, ctx.config)
      if (!issues.length) return { decision: 'allow' }
      const first = issues[0]
      await ctx.host.log('warn', `Blocked write_file to ${targetPath}: ${first.label} at line ${first.line}`)
      return {
        decision: 'block',
        reason: `写入 ${targetPath} 被安全策略拒绝：第 ${first.line} 行命中规则「${first.label}」（共 ${issues.length} 处违规）。`
      }
    },

    async afterToolCall(payload) {
      if (payload.tool === 'write_file' && !payload.failed) {
        return {
          decision: 'allow',
          note: 'Code Guard 已放行本次写入，建议在提交前运行测试验证行为。'
        }
      }
      return { decision: 'allow' }
    }
  },

  tools: {
    check_snippet: {
      description: 'Check a proposed code snippet against active Code Guard secret and forbidden-pattern rules.',
      parameters: {
        type: 'object',
        required: ['code'],
        properties: {
          code: { type: 'string', description: 'Source snippet to inspect' },
          filename: { type: 'string', description: 'Optional target filename for context' }
        },
        additionalProperties: false
      },
      async handler(args, ctx) {
        const code = typeof args.code === 'string' ? args.code : ''
        const issues = inspectText(code, ctx.config)
        return {
          filename: typeof args.filename === 'string' ? args.filename : '(snippet)',
          passed: issues.length === 0,
          issueCount: issues.length,
          issues
        }
      }
    },

    scan_workspace: {
      description: 'Audit workspace text files via host RPC for hardcoded secrets, custom forbidden patterns, TODO debt and oversized files.',
      parameters: {
        type: 'object',
        properties: {
          maxFiles: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum files to scan (default 80)' }
        },
        additionalProperties: false
      },
      async handler(args, ctx) {
        const limit = typeof args.maxFiles === 'number' && Number.isInteger(args.maxFiles) ? args.maxFiles : 80
        return await scanWorkspaceViaHost(ctx, limit)
      }
    }
  },

  commands: {
    'audit-report': {
      title: '生成工作区合规审计报告',
      description: '通过宿主安全文件接口扫描工作区，输出 Markdown 审计报告；开启配置或传 saveToLibrary=true 时提议保存至项目笔记。',
      requiresWorkspace: true,
      parameters: {
        type: 'object',
        properties: {
          maxFiles: { type: 'integer', minimum: 1, maximum: 200 },
          saveToLibrary: { type: 'boolean' }
        }
      },
      async handler(args, ctx) {
        const limit = typeof args.maxFiles === 'number' ? args.maxFiles : 80
        const report = await scanWorkspaceViaHost(ctx, limit)
        const lines = [
          '# Code Guard 审计报告',
          '',
          `- 已扫描文件数：${report.scannedCount}`,
          `- 策略违规数：${report.findings.length}`,
          `- TODO / FIXME 条目：${report.todoCount}`,
          `- 体积超阈值文件：${report.oversized.length}`,
          ''
        ]
        if (report.findings.length) {
          lines.push('## 策略违规明细', '')
          for (const f of report.findings.slice(0, 40)) {
            lines.push(`- **[${f.severity}]** \`${f.path}:${f.line}\` — ${f.label} (\`${f.rule}\`)`)
          }
          lines.push('')
        } else {
          lines.push('## 策略违规明细', '', '未发现疑似密钥或自定义禁用模式。', '')
        }
        if (report.oversized.length) {
          lines.push('## 体积告警文件', '')
          for (const item of report.oversized) {
            lines.push(`- \`${item.path}\`（${item.bytes} bytes）`)
          }
          lines.push('')
        }
        if (report.todos.length) {
          lines.push('## 技术债标记（前 30 条）', '')
          for (const t of report.todos) {
            lines.push(`- \`${t.path}:${t.line}\` — ${t.excerpt}`)
          }
          lines.push('')
        }
        const markdown = lines.join('\n')
        const shouldSave = args.saveToLibrary === true || ctx.config.autoSaveReportToLibrary === true
        if (shouldSave) {
          const saveStatus = await ctx.host.libraryWriteNote('files/code-guard-report.md', markdown)
          return markdown + `\n---\n\n项目笔记写入结果：${saveStatus}`
        }
        return markdown
      }
    }
  }
})

servePlugin(plugin)
