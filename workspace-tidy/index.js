/**
 * Workspace tidy plugin.
 *
 * When a turn ends, moves files that were newly created directly in the workspace root
 * during that turn into dated folders under the archive directory. Moves only, never
 * deletes. Files referenced by the final reply or by delivery tool calls stay in place.
 * Every move is appended to <archiveDir>/.tidy-log.jsonl and can be undone with the
 * workspace_tidy tool.
 */
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const name = 'workspace-tidy'

export const inject = ['tools', 'systemPrompt', 'workingDirectory']

export const DEFAULTS = {
  enabled: true,
  archiveDir: '归档',
  monthSubdir: true,
  dryRun: false,
  maxFilesPerTurn: 40,
  noticeHours: 24,
  excludeOrigins: ['subagent', 'side', 'rewind'],
  protect: [
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package-lock.json', 'yarn.lock',
    'README*', 'AGENTS.md', 'CLAUDE.md', 'tsconfig*.json', '.gitignore', '.env', '.env.*',
    'Makefile', 'Dockerfile', 'docker-compose*', '*.sln', '*.csproj', '*.vcxproj',
  ],
  rules: [
    {
      extensions: ['.sh', '.py', '.ps1', '.bat', '.cmd', '.mjs', '.js', '.cjs', '.sql', '.log', '.json', '.txt', '.new', '.tmp'],
      target: '{archiveDir}/脚本/{yyyyMM}',
    },
    {
      nameIncludes: ['巡检报告'],
      extensions: ['.docx', '.doc', '.pdf', '.md', '.xlsx', '.xls', '.pptx', '.ppt', '.png', '.jpg', '.jpeg'],
      target: '{archiveDir}/巡检报告/{yyyyMM}',
    },
    {
      extensions: ['.docx', '.doc', '.pdf', '.md', '.xlsx', '.xls', '.pptx', '.ppt', '.csv', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.zip', '.7z', '.tar', '.gz'],
      target: '{archiveDir}/专题报告/{yyyyMM}',
    },
  ],
}

const SECTION_ORDER = 871

/* ------------------------------------------------------------------ */
/* plugin entry                                                        */
/* ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  /** @type {Map<string, {cwd: string, names: Set<string>, turn: number | null, at: number}>} */
  const snapshots = new Map()

  const wdService = () => {
    try { return ctx.get ? ctx.get('workingDirectory') : undefined } catch { return undefined }
  }
  const sessionOf = (agent) => (agent && agent.session) || undefined
  const sessionIdOf = (session) => String((session && session.id) || '')
  const cwdOf = (session) => {
    if (!session) return undefined
    try {
      const service = wdService()
      const value = service && service.get ? service.get(session) : undefined
      if (value) return path.resolve(value)
    } catch { /* fall back to the session header */ }
    const fallback = session.header && session.header.cwd
    return fallback ? path.resolve(fallback) : undefined
  }
  const isLocalSession = (session) => {
    try {
      const service = wdService()
      if (!service || !service.host) return true
      return service.host(session) === undefined
    } catch {
      return false
    }
  }
  const isExcluded = (session) => {
    const origin = session && session.header && session.header.origin
    return !!origin && cfg.excludeOrigins.includes(origin)
  }
  const trackable = (session) => cfg.enabled && !!session && isLocalSession(session) && !isExcluded(session)

  const snapshot = (session, turn) => {
    if (!trackable(session)) return
    const cwd = cwdOf(session)
    if (!cwd) return
    let names
    try { names = listRootFileNames(cwd) } catch { return }
    snapshots.set(sessionIdOf(session), { cwd, names, turn: typeof turn === 'number' ? turn : null, at: Date.now() })
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    try {
      if (event.type === 'turn/start') snapshot(session, event.data && event.data.turn)
      else if (event.type === 'workspace-root/change') snapshot(session, null)
    } catch (error) {
      warn(ctx, error)
    }
  })

  ctx.on('session/disposed', (session) => {
    snapshots.delete(sessionIdOf(session))
  })

  // Prime snapshots for sessions already alive when the plugin is installed or reloaded.
  try {
    const sessions = ctx.get ? ctx.get('sessions') : undefined
    const list = sessions && sessions.list ? sessions.list() : []
    for (const session of list) snapshot(session, null)
  } catch { /* optional */ }

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const session = sessionOf(agent)
    try {
      if (!trackable(session)) return
      const key = sessionIdOf(session)
      const snap = snapshots.get(key)
      snapshots.delete(key)
      if (!snap) return
      if (snap.turn !== null && snap.turn !== turn) return
      const cwd = snap.cwd
      const current = cwdOf(session)
      if (current && path.resolve(current) !== cwd) return
      let entries
      try { entries = listRootFiles(cwd) } catch { return }
      const fresh = []
      for (const entry of entries) {
        if (!entry.isFile) continue
        if (entry.name.startsWith('.')) continue
        if (snap.names.has(entry.name)) continue
        fresh.push(entry.name)
      }
      if (!fresh.length) return
      const referenced = referencedNames(session, turn, fresh)
      const now = new Date()
      const result = tidyRoot(cwd, fresh, { sessionId: key, turn }, cfg, now, referenced)
      commitTidy(cwd, cfg, now, result, { sessionId: key, turn })
      if (result.moved.length) {
        try {
          ctx.logger?.info?.(`workspace-tidy: ${result.dryRun ? '[dry-run] ' : ''}moved ${result.moved.length} file(s) in ${cwd} -> ${cfg.archiveDir}/`)
        } catch { /* logging is optional */ }
      }
    } catch (error) {
      warn(ctx, error)
    } finally {
      // Keep a fresh baseline: a steered continuation in the same turn may stop again.
      try { if (session) snapshot(session, turn) } catch { /* ignore */ }
    }
  })

  ctx.tools.register({
    name: 'workspace_tidy',
    host: 'independent',
    description:
      '查看工作区自动收纳插件的配置与记录（status），或把最近一批已收纳文件移回根目录原位（undo）。'
      + '插件每轮结束时只移动、不删除本轮在根目录新建且未被回复/投递工具引用的匹配文件，记录写在 归档/.tidy-log.jsonl。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'undo'],
          description: 'status=查看配置、最近一次收纳摘要与最近移动记录；undo=撤销最近一批（或 batch_id 指定的一批）移动。',
        },
        limit: {
          type: 'integer',
          description: '仅 status：最多显示多少条最近移动记录，默认 20，最大 100。',
        },
        batch_id: {
          type: 'string',
          description: '仅 undo：要撤销的批次 ID；省略则选最近一批尚未撤销的移动。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      return runTidyTool(ctx, cfg, args || {}, exec)
    },
  })

  ctx.systemPrompt.section({
    name: 'workspace-tidy',
    order: SECTION_ORDER,
    text: (assembly) => {
      try {
        const session = assembly && assembly.session
        if (!session) return ''
        return renderPromptSection(cwdOf(session), cfg)
      } catch {
        return ''
      }
    },
  })
}

/* ------------------------------------------------------------------ */
/* turn tidy engine                                                    */
/* ------------------------------------------------------------------ */

/**
 * Move selected new root files into their archive folders.
 * @param {string} cwd workspace root
 * @param {string[]} candidates basenames newly created in the root this turn
 * @param {{sessionId?: string, turn?: number, batchId?: string}} meta
 * @param {object} cfg normalized config
 * @param {Date} now
 * @param {Set<string>} referenced basenames referenced by the reply or delivery tools
 */
export function tidyRoot(cwd, candidates, meta, cfg, now = new Date(), referenced = new Set()) {
  const root = path.resolve(cwd)
  const plan = planMoves(root, candidates, cfg, now, referenced)
  const batchId = (meta && meta.batchId) || newBatchId(now)
  const moved = []
  const skipped = [...plan.skipped]
  for (const item of plan.moves) {
    const src = path.join(root, item.name)
    let st
    try { st = statSync(src) } catch { continue }
    if (!st.isFile()) continue
    const destDirAbs = path.join(root, item.dir)
    let dest
    try {
      if (!cfg.dryRun) mkdirSync(destDirAbs, { recursive: true })
      dest = uniqueDestination(destDirAbs, item.name)
      if (!cfg.dryRun) renameSync(src, dest)
    } catch (error) {
      skipped.push({ name: item.name, reason: `move-failed: ${error && error.message ? error.message : error}` })
      continue
    }
    moved.push({
      name: item.name,
      from: item.name,
      to: path.relative(root, dest).split(path.sep).join('/'),
      bytes: st.size,
    })
  }
  return { batchId, moved, skipped, dryRun: cfg.dryRun === true }
}

/** Persist the move log and the per-workspace last-run summary for one tidy result. */
export function commitTidy(cwd, cfg, now, result, meta = {}) {
  const root = path.resolve(cwd)
  const summary = {
    at: now.toISOString(),
    cwd: root,
    sessionId: meta.sessionId,
    turn: meta.turn,
    batchId: result.batchId,
    dryRun: result.dryRun,
    moved: result.moved,
    skipped: (result.skipped || []).slice(0, 80),
  }
  if (result.moved.length && !result.dryRun) {
    appendLog(root, cfg, result.moved.map((m) => ({
      at: now.toISOString(),
      batchId: result.batchId,
      type: 'move',
      sessionId: meta.sessionId,
      turn: meta.turn,
      name: m.name,
      from: m.from,
      to: m.to,
      bytes: m.bytes,
    })))
  }
  writeLast(root, cfg, summary)
  return summary
}

export function planMoves(cwd, candidates, cfg, now = new Date(), referenced = new Set()) {
  const root = path.resolve(cwd)
  const moves = []
  const skipped = []
  const seen = new Set()
  for (const raw of [...(candidates || [])].sort()) {
    const fileName = String(raw)
    if (seen.has(fileName)) continue
    seen.add(fileName)
    if (fileName.startsWith('.') || /[\\/]/.test(fileName)) {
      skipped.push({ name: fileName, reason: 'hidden-or-path' })
      continue
    }
    if (referenced && referenced.has(fileName)) {
      skipped.push({ name: fileName, reason: 'referenced' })
      continue
    }
    if (isProtected(fileName, cfg.protect)) {
      skipped.push({ name: fileName, reason: 'protected' })
      continue
    }
    const rule = matchRule(fileName, cfg.rules)
    if (!rule) {
      skipped.push({ name: fileName, reason: 'no-rule' })
      continue
    }
    const dirRel = renderTarget(rule, cfg, now)
    if (!dirRel) {
      skipped.push({ name: fileName, reason: 'bad-target' })
      continue
    }
    const destDir = path.resolve(root, dirRel)
    const inside = path.relative(root, destDir)
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      skipped.push({ name: fileName, reason: 'outside-workspace' })
      continue
    }
    moves.push({ name: fileName, dir: inside.split(path.sep).join('/') })
  }
  if (moves.length > cfg.maxFilesPerTurn) {
    const over = moves.splice(cfg.maxFilesPerTurn)
    for (const item of over) skipped.push({ name: item.name, reason: 'over-limit' })
  }
  return { moves, skipped }
}

/* ------------------------------------------------------------------ */
/* tool actions                                                        */
/* ------------------------------------------------------------------ */

async function runTidyTool(ctx, cfg, args, exec) {
  const cwd = callerCwd(ctx, exec)
  switch (args.action) {
    case 'status':
      return actionStatus(cwd, cfg, args)
    case 'undo':
      return actionUndo(cwd, cfg, args)
    default:
      throw new Error(`workspace_tidy: unknown action ${JSON.stringify(args.action)}`)
  }
}

function callerCwd(ctx, exec) {
  const agent = exec && exec.agent
  const session = agent && agent.session
  if (!session) throw new Error('workspace_tidy 只能在会话中调用（当前缺少调用者会话）')
  let cwd
  try {
    const wd = ctx.get ? ctx.get('workingDirectory') : undefined
    if (wd) cwd = wd.get(session) || undefined
  } catch { /* fall through */ }
  if (!cwd) cwd = session.header && session.header.cwd
  if (!cwd) throw new Error('当前会话没有工作目录，无法整理工作区')
  return path.resolve(cwd)
}

export function actionStatus(cwd, cfg, args = {}) {
  const limit = Math.max(1, Math.min(100, Number.isInteger(args.limit) ? args.limit : 20))
  const root = path.resolve(cwd)
  const lines = []
  lines.push(`工作区: ${root}`)
  lines.push(`自动收纳: ${cfg.enabled ? '开启' : '关闭'}${cfg.dryRun ? '（dry-run，只记录不移动）' : '（只移动不删除）'}；归档目录: ${cfg.archiveDir}/；按年月分子目录: ${cfg.monthSubdir ? '是' : '否'}`)
  lines.push('规则:')
  for (const rule of cfg.rules) {
    const exts = Array.isArray(rule.extensions) ? rule.extensions.join(' ') : ''
    const inc = Array.isArray(rule.nameIncludes) && rule.nameIncludes.length ? ` 文件名含 [${rule.nameIncludes.join('、')}]` : ''
    lines.push(`- ${exts}${inc} → ${rule.target}`)
  }
  lines.push(`保护文件名: ${(cfg.protect || []).join(', ') || '无'}；排除会话来源: ${(cfg.excludeOrigins || []).join('/') || '无'}；每轮上限 ${cfg.maxFilesPerTurn}`)
  const last = readLast(root, cfg)
  if (last) {
    const moved = Array.isArray(last.moved) ? last.moved : []
    const skipped = Array.isArray(last.skipped) ? last.skipped : []
    lines.push(`最近一次（${fmtTime(last.at)}${last.dryRun ? '，dry-run' : ''}${last.undone ? '，已撤销' : ''}）：移动 ${moved.length} 个，跳过 ${skipped.length} 个`)
    for (const m of moved.slice(0, 10)) lines.push(`  ${m.from} → ${m.to}`)
    if (moved.length > 10) lines.push(`  …其余 ${moved.length - 10} 个省略`)
    if (skipped.length) {
      lines.push(`  跳过: ${skipped.slice(0, 10).map((s) => `${s.name}(${s.reason})`).join('；')}${skipped.length > 10 ? ' …' : ''}`)
    }
  } else {
    lines.push('最近一次：暂无记录')
  }
  const entries = readLog(root, cfg)
  const moves = entries.filter((e) => e && e.type === 'move').slice(-limit)
  if (moves.length) {
    lines.push(`最近移动记录（最新 ${moves.length} 条，日志: ${path.join(cfg.archiveDir, '.tidy-log.jsonl')}）:`)
    for (const e of moves) lines.push(`- ${fmtTime(e.at)} [${e.batchId}] ${e.from} → ${e.to}`)
  } else {
    lines.push('尚无移动记录。')
  }
  return lines.join('\n')
}

export function actionUndo(cwd, cfg, args = {}) {
  const root = path.resolve(cwd)
  const entries = readLog(root, cfg)
  const moveEntries = entries.filter((e) => e && e.type === 'move')
  if (!moveEntries.length) return '没有可撤销的移动记录。'
  const undone = new Set(entries.filter((e) => e && e.type === 'undo').map((e) => e.batchId))
  let batchId = typeof args.batch_id === 'string' ? args.batch_id.trim() : ''
  if (!batchId) {
    for (let i = moveEntries.length - 1; i >= 0; i -= 1) {
      if (!undone.has(moveEntries[i].batchId)) { batchId = moveEntries[i].batchId; break }
    }
  }
  if (!batchId) return '最近所有批次都已撤销，没有可撤销的移动。'
  if (undone.has(batchId)) return `批次 ${batchId} 已经撤销过。`
  const moves = moveEntries.filter((e) => e.batchId === batchId)
  const restored = []
  const failed = []
  for (const e of moves.slice().reverse()) {
    const archived = path.join(root, e.to)
    const original = path.join(root, e.from)
    if (!existsSync(archived)) { failed.push(`${e.from}（归档文件不存在）`); continue }
    if (existsSync(original)) { failed.push(`${e.from}（根目录已有同名文件）`); continue }
    try {
      mkdirSync(path.dirname(original), { recursive: true })
      renameSync(archived, original)
      restored.push(e.from)
      appendLog(root, cfg, [{ at: new Date().toISOString(), batchId, type: 'undo', name: e.name, from: e.to, to: e.from }])
    } catch (error) {
      failed.push(`${e.from}（${error && error.message ? error.message : error}）`)
    }
  }
  if (restored.length) {
    writeLast(root, cfg, { at: new Date().toISOString(), cwd: root, batchId, undone: true, dryRun: false, moved: [], skipped: [] })
  }
  const lines = [`撤销批次 ${batchId}：恢复 ${restored.length} 个，失败 ${failed.length} 个。`]
  if (restored.length) lines.push(`已移回根目录: ${restored.join('、')}`)
  if (failed.length) lines.push(`未恢复: ${failed.join('；')}`)
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* prompt injection                                                    */
/* ------------------------------------------------------------------ */

function renderPromptSection(cwd, cfg) {
  if (!cfg.enabled || !cwd) return ''
  const root = path.resolve(cwd)
  const lines = []
  lines.push('## 工作区整理（workspace-tidy）')
  lines.push('根目录只保留项目文件与需要在回复/投递中引用的交付物。约定：临时脚本与中间产物写到 `.dsh-tmp/YYYYMM/`；交付文档直接写到 `归档/巡检报告/YYYYMM/` 或 `归档/专题报告/YYYYMM/`。每轮结束时插件会把本轮在根目录新建、未被回复或投递工具引用的匹配文件自动移入归档（只移动不删除）。')
  const last = readLast(root, cfg)
  const at = last && Date.parse(last.at || '')
  if (last && Array.isArray(last.moved) && last.moved.length && Number.isFinite(at) && Date.now() - at <= cfg.noticeHours * 3600 * 1000) {
    const shown = last.moved.slice(0, 4).map((m) => `\`${m.name}\` → \`${m.to}\``).join('；')
    const more = last.moved.length > 4 ? ` 等 ${last.moved.length} 个` : ''
    lines.push(`上次收纳（${fmtTime(last.at)}${last.dryRun ? '，dry-run' : ''}）：${shown}${more}。`)
  }
  lines.push('可用 `workspace_tidy(action="status")` 查看最近记录，`workspace_tidy(action="undo")` 撤销最近一批移动。')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* turn references                                                     */
/* ------------------------------------------------------------------ */

function eventsOfTurn(session, turn) {
  let events = []
  try {
    if (typeof session.snapshotEvents === 'function') events = [...session.snapshotEvents()]
    else if (typeof session.ownEvents === 'function') events = [...session.ownEvents()]
  } catch { events = [] }
  let start = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (e && e.type === 'turn/start' && e.data && e.data.turn === turn) { start = i; break }
  }
  return start >= 0 ? events.slice(start) : events
}

function referencedNames(session, turn, candidates) {
  const out = new Set()
  if (!candidates || !candidates.length) return out
  const events = eventsOfTurn(session, turn)
  const texts = []
  let lastAssistantText = ''
  for (const ev of events) {
    if (!ev) continue
    if (ev.type === 'assistant/message') {
      const message = ev.data && ev.data.message
      const content = message && Array.isArray(message.content) ? message.content : []
      const parts = []
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
      const text = parts.join('\n')
      if (text.trim()) lastAssistantText = text
    } else if (ev.type === 'tool/call') {
      const toolName = String((ev.data && ev.data.name) || '')
      if (/present|return.?file|send|deliver|publish/i.test(toolName)) {
        const args = ev.data && ev.data.arguments
        texts.push(typeof args === 'string' ? args : safeJson(args))
      }
    }
  }
  if (lastAssistantText) texts.push(lastAssistantText)
  for (const name of candidates) {
    for (const text of texts) {
      if (text && text.includes(name)) { out.add(name); break }
    }
  }
  return out
}

/* ------------------------------------------------------------------ */
/* config, rules, storage                                              */
/* ------------------------------------------------------------------ */

export function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const cfg = { ...DEFAULTS, ...raw }
  if (Array.isArray(raw.excludeOrigins)) cfg.excludeOrigins = raw.excludeOrigins.map(String)
  if (Array.isArray(raw.protect)) cfg.protect = raw.protect.map(String)
  if (Array.isArray(raw.rules)) {
    cfg.rules = raw.rules
      .filter((r) => r && typeof r === 'object')
      .map((r) => ({
        ...r,
        extensions: Array.isArray(r.extensions) ? r.extensions.map((x) => String(x).toLowerCase()) : [],
        nameIncludes: Array.isArray(r.nameIncludes) ? r.nameIncludes.map(String) : [],
      }))
  }
  cfg.archiveDir = safeRelDir(cfg.archiveDir) || DEFAULTS.archiveDir
  cfg.maxFilesPerTurn = Number.isInteger(cfg.maxFilesPerTurn) && cfg.maxFilesPerTurn > 0 ? cfg.maxFilesPerTurn : DEFAULTS.maxFilesPerTurn
  cfg.noticeHours = Number.isFinite(cfg.noticeHours) && cfg.noticeHours > 0 ? cfg.noticeHours : DEFAULTS.noticeHours
  cfg.monthSubdir = cfg.monthSubdir !== false
  cfg.enabled = cfg.enabled !== false
  cfg.dryRun = cfg.dryRun === true
  return cfg
}

function safeRelDir(value) {
  if (typeof value !== 'string') return undefined
  let s = value.trim().replace(/\\/g, '/')
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return undefined
  const parts = s.split('/').filter((p) => p && p !== '.')
  if (!parts.length || parts.some((p) => p === '..')) return undefined
  return parts.join('/')
}

function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/\\\\]*')
    .replace(/\?/g, '[^/\\\\]')
  return new RegExp(`^${escaped}$`, 'i')
}

function isProtected(fileName, patterns) {
  for (const pattern of patterns || []) {
    try {
      if (globToRegExp(pattern).test(fileName)) return true
    } catch { /* ignore a bad pattern */ }
  }
  return false
}

function matchRule(fileName, rules) {
  const ext = path.extname(fileName).toLowerCase()
  const lower = fileName.toLowerCase()
  for (const rule of rules || []) {
    const exts = Array.isArray(rule.extensions) ? rule.extensions.map((x) => String(x).toLowerCase()) : []
    if (!exts.includes(ext)) continue
    if (Array.isArray(rule.nameIncludes) && rule.nameIncludes.length) {
      const inc = rule.nameIncludes.map((x) => String(x).toLowerCase())
      if (!inc.some((x) => lower.includes(x))) continue
    }
    return rule
  }
  return undefined
}

function renderTarget(rule, cfg, now) {
  let tpl = String(rule.target || '').replace(/\\/g, '/')
  if (!cfg.monthSubdir) tpl = tpl.replace(/\{yyyyMM\}/g, '')
  tpl = tpl.replace(/\{archiveDir\}/g, cfg.archiveDir).replace(/\{yyyyMM\}/g, yyyyMM(now))
  return safeRelDir(tpl)
}

function uniqueDestination(dirAbs, fileName) {
  const ext = path.extname(fileName)
  const base = ext ? fileName.slice(0, -ext.length) : fileName
  let candidate = path.join(dirAbs, fileName)
  let n = 2
  while (existsSync(candidate)) {
    candidate = path.join(dirAbs, `${base}-${n}${ext}`)
    n += 1
  }
  return candidate
}

function listRootFiles(cwd) {
  return readdirSync(cwd, { withFileTypes: true }).map((entry) => ({ name: entry.name, isFile: entry.isFile() }))
}

function listRootFileNames(cwd) {
  return new Set(
    readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  )
}

function logPath(root, cfg) {
  return path.join(root, cfg.archiveDir, '.tidy-log.jsonl')
}

function lastPath(root, cfg) {
  return path.join(root, cfg.archiveDir, '.tidy-last.json')
}

function appendLog(root, cfg, entries) {
  if (!entries.length) return
  const file = logPath(root, cfg)
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')
  } catch { /* best effort */ }
}

function writeLast(root, cfg, summary) {
  try {
    const file = lastPath(root, cfg)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  } catch { /* best effort */ }
}

function readLast(root, cfg) {
  try {
    return JSON.parse(readFileSync(lastPath(root, cfg), 'utf8'))
  } catch {
    return undefined
  }
}

function readLog(root, cfg) {
  const file = logPath(root, cfg)
  if (!existsSync(file)) return []
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const obj = JSON.parse(trimmed)
      if (obj && typeof obj === 'object') out.push(obj)
    } catch { /* skip malformed lines */ }
  }
  return out
}

function newBatchId(now) {
  return `tidy-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function warn(ctx, error) {
  try {
    ctx.logger?.warn?.(`workspace-tidy: ${error && error.stack ? error.stack : error}`)
  } catch { /* ignore */ }
}

function safeJson(value) {
  try { return JSON.stringify(value) } catch { return String(value) }
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function yyyyMM(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}`
}

function fmtTime(value) {
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value || '')
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
