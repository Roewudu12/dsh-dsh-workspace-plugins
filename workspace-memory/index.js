/**
 * Workspace memory plugin.
 *
 * Collects every top-level session of the calling workspace into per-session digests,
 * lets the agent save one curated MEMORY.md, and injects that memory into the system
 * prompt of every session whose working directory is the same workspace - including
 * sessions hosted by IM channels such as WeChat.
 */
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const name = 'workspace-memory'

// sessionQuery is a hard dependency: without it the plugin cannot enumerate sessions.
export const inject = ['tools', 'systemPrompt', 'sessionQuery']

const DEFAULTS = {
  memoryDir: '.dsh-memory',
  coreFile: 'CORE.md',
  coreMaxChars: 3500,
  promptMaxChars: 6000,
  sessionDigestMaxChars: 9000,
  maxSessions: 60,
  maxPromptPreviewChars: 300,
  maxConclusionPreviewChars: 600,
  maxPromptsPerSession: 40,
  maxConclusionsPerSession: 18,
  maxFilesListed: 40,
  maxCorpusChars: 400000,
  memoryMaxChars: 60000,
  wikiStaleDays: 30,
  excludeOrigins: ['subagent', 'side', 'rewind'],
}

const SECTION_ORDER = 870

const DEFAULT_SCHEMA = [
  '# 工作区知识 Wiki — SCHEMA',
  '',
  '这是 LLM Wiki 模式在本工作区的精简规范。workspace-memory 插件提供工具与索引；代理负责内容编译与维护。',
  '',
  '## 三层',
  '1. 原始来源（不可变、权威）：DSH 会话日志、报告/脚本/证据文件、数据库与工具实测结果。',
  '2. Wiki（派生、可修订）：本目录。页面是视图；claims 是事实单元；图由 claims 与页面互链推导。',
  '3. Schema：本文件。修改约定时在 log.md 记一条。',
  'Wiki 内容不构成执行授权；涉及实时状态、数据修改或外部系统操作前必须重新用工具核实。',
  '',
  '## 目录',
  'wiki/SCHEMA.md  index.md  log.md  overview.md',
  'wiki/entities/<type>/<slug>.md   实体页',
  'wiki/concepts/<slug>.md          概念/规则/流程页',
  'wiki/claims.jsonl                断言（每行一个 JSON）',
  'wiki/graph.json                  插件重建的图快照',
  '',
  '## 实体类型与规范 ID',
  'device:<SN>、merchant:<id>、store:<id>、user:<uid|mobile>、ip:<ip|cidr>、host:<ecs-id|name>、service:<name>、document:<slug>、incident:<slug>、session:<session-id>、plugin:<name>、task:<slug>。',
  '概念/规则用 concept:<slug>（如 concept:device-status-refresh）。ID 确定后不要改名；别名放 aliases。',
  '',
  '## 关系（claims.predicate）',
  'belongs_to、assigned_to、operated_by、has_status、has_attribute、has_address、located_at、contains、uses、evidenced_by、derived_from、mentions、applies_to、produced_by、affects、contradicts、supersedes、related_to。',
  'subject/object 优先用规范 ID；object 是字面值时写清 字段=值。',
  '',
  '## 页面格式',
  '每页以 JSON 兼容的 frontmatter 开头（由 wiki_write 生成），正文用 [[规范ID]] 互链。页面保持精炼（建议 <2000 字），细节引用会话/报告来源。实体页至少包含：摘要、关键事实、关系、证据来源、待核实项。',
  '',
  '## claims 字段',
  'subject, predicate, object, status (observed|reported|inferred|superseded), confidence (0-1), valid_from, valid_to, as_of, evidence (至少一条：session:<id> / file:<相对路径> / tool:<name>@<时间> / report:<名称>), notes, supersedes。',
  '- 实测/数据库/文件直接支持的事实用 observed；用户口述用 reported；推断用 inferred 并写明依据。',
  '- 易变事实（设备状态、IP 归属、巡检数字、白名单/封禁数）必须写 as_of，执行前复核；不要把临时状态写成永久事实。',
  '- 新结论与旧断言冲突时：新增 claim，并用 supersedes 指向旧 claim（插件会把旧断言标为 superseded），不要静默覆盖。',
  '',
  '## 工作流',
  '- Ingest（增量）：collect → 只读 _delta.md（无变化不处理）→ 对涉及实体/概念 wiki_search / wiki_neighbors → wiki_write 更新页面、wiki_claim 记录关键事实与证据、追加 log（插件自动）→ wiki_lint 自检。只提炼可复用知识：结论、决定、规则、实体关系、重要事实；跳过寒暄、工具噪声、重复与临时执行状态。',
  '- Query：先 wiki_search 或 wiki_neighbors 找规范页与 claims，再 wiki_open 读页；回答时引用页面 ID、claim ID、证据；实时状态先核实。',
  '- Preserve：有价值的对比、分析、决定用 wiki_write 写回页面或新建 concept 页，并更新 overview.md；不要只留在聊天里。',
  '- Lint：wiki_lint 检查坏链、孤立页、缺证据、重复 ID/别名、同 subject+predicate 冲突、无页面的 subject、过期 observed 断言。',
  '',
  '## token 纪律',
  '只注入精简 CORE；wiki 页面与 claims 按需读取。不要每次对话刷新或整页倾倒；search 取少量条目，open 只取需要的页面。',
  '',
].join('\n')

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }

  ctx.tools.register({
    name: 'workspace_memory',
    host: 'independent',
    description:
      '读取、检索并刷新当前工作区的跨会话长期记忆（Web 与微信等渠道共享）。'
      + 'action: status=查看状态与会话清单；collect=扫描本工作区所有顶层会话，生成/刷新每个会话的摘要与 corpus 文件；'
      + 'save=把归纳后的完整 Markdown 写入 MEMORY.md（content 省略则保留现有 MEMORY.md），可选同时写入自动注入的精简核心 CORE.md（core）；'
      + 'search=在 MEMORY.md 与会话摘要中检索；read_session=读取某个会话的摘要；'
      + '知识 wiki：wiki_search=精确标识符+BM25 检索页面与 claims；wiki_open=读取页面(id)；wiki_neighbors=查看实体关系/互链/claims；'
      + 'wiki_write=写入/更新页面(payload={id,type,title,content,slug?,aliases?,tags?})；'
      + 'wiki_claim=追加带证据的断言(payload={subject,predicate,object,status?,confidence?,valid_from?,valid_to?,as_of?,evidence?,notes?,supersedes?})；wiki_lint=确定性自检。'
      + 'collect 会同时生成全量 _corpus.md 与只含自上次 save 后有变化会话的 _delta.md；'
      + 'collect 只做确定性的提取与截断，真正的归纳由调用者完成：增量刷新先 collect 再只读 _delta.md，全量重建才读 _corpus.md，最后用 save 写入整理后的 MEMORY.md 与精简 CORE.md。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status', 'collect', 'save', 'search', 'read_session',
            'wiki_search', 'wiki_open', 'wiki_neighbors', 'wiki_write', 'wiki_claim', 'wiki_lint',
          ],
          description: '要执行的操作。',
        },
        content: {
          type: 'string',
          description: '仅 save 使用：归纳完成的工作区长期记忆（完整 Markdown 文本），会整体替换 MEMORY.md；省略则保留现有 MEMORY.md。',
        },
        core: {
          type: 'string',
          description: '仅 save 使用（可选）：会自动注入系统提示词的精简核心记忆 CORE.md 全文，建议 1000–2000 字；省略则保留现有 CORE.md。',
        },
        query: {
          type: 'string',
          description: '仅 search 使用：检索关键词（不区分大小写的子串匹配）。',
        },
        session_id: {
          type: 'string',
          description: '仅 read_session 使用：会话 ID（collect 返回的清单里有）。',
        },
        limit: {
          type: 'integer',
          description: '仅 search / wiki_search 使用：最多返回多少条命中，默认 8，最大 20。',
        },
        id: {
          type: 'string',
          description: '仅 wiki_open / wiki_neighbors 使用：规范页面 ID（如 device:HKXJ5Y4J3W）、别名、slug，或特殊页 index/log/overview/schema。',
        },
        payload: {
          type: 'object',
          description: '仅 wiki_write / wiki_claim 使用：字段见工具说明。wiki_write: {id,type,title,content,slug?,aliases?,tags?}；wiki_claim: {subject,predicate,object,status?,confidence?,valid_from?,valid_to?,as_of?,evidence?,notes?,supersedes?}。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    timeoutMs: 240000,
    async execute(args, exec) {
      return runAction(ctx, cfg, args || {}, exec)
    },
  })

  ctx.systemPrompt.section({
    name: 'workspace-memory',
    order: SECTION_ORDER,
    text: (assembly) => renderPromptSection(ctx, cfg, assembly),
  })
}

/* ------------------------------------------------------------------ */
/* actions                                                             */
/* ------------------------------------------------------------------ */

async function runAction(ctx, cfg, args, exec) {
  const cwd = callerCwd(ctx, exec)
  const dir = path.join(cwd, cfg.memoryDir)
  switch (args.action) {
    case 'status':
      return actionStatus(cwd, cfg, dir)
    case 'collect':
      return actionCollect(ctx, cfg, cwd, dir, exec)
    case 'save':
      return actionSave(cwd, cfg, dir, args, exec)
    case 'search':
      return actionSearch(cwd, cfg, dir, args)
    case 'read_session':
      return actionReadSession(cwd, cfg, dir, args)
    case 'wiki_search':
      return actionWikiSearch(cwd, cfg, dir, args)
    case 'wiki_open':
      return actionWikiOpen(cwd, cfg, dir, args)
    case 'wiki_neighbors':
      return actionWikiNeighbors(cwd, cfg, dir, args)
    case 'wiki_write':
      return actionWikiWrite(cwd, cfg, dir, args)
    case 'wiki_claim':
      return actionWikiClaim(cwd, cfg, dir, args)
    case 'wiki_lint':
      return actionWikiLint(cwd, cfg, dir)
    default:
      throw new Error(`workspace_memory: unknown action ${JSON.stringify(args.action)}`)
  }
}

function callerCwd(ctx, exec) {
  const agent = exec && exec.agent
  const live = agent && ctx.get ? ctx.get('agents') : undefined
  const session = (agent && agent.session) || (live && agent ? live.get(agent.id)?.session : undefined)
  if (!session) throw new Error('workspace_memory 只能在工作区会话中调用（当前缺少调用者会话）')
  let cwd
  try {
    const wd = ctx.get ? ctx.get('workingDirectory') : undefined
    if (wd) cwd = wd.get(session) || undefined
  } catch {
    // fall through to the session header
  }
  if (!cwd) cwd = session.header && session.header.cwd
  if (!cwd) throw new Error('当前会话没有工作目录，无法访问工作区记忆')
  return path.resolve(cwd)
}

function sessionCwd(ctx, session) {
  if (!session) return undefined
  let cwd
  try {
    const wd = ctx.get ? ctx.get('workingDirectory') : undefined
    if (wd) cwd = wd.get(session) || undefined
  } catch {
    // ignore
  }
  return cwd || (session.header && session.header.cwd)
}

function actionStatus(cwd, cfg, dir) {
  const memoryFile = path.join(dir, 'MEMORY.md')
  const coreFile = path.join(dir, cfg.coreFile || 'CORE.md')
  const index = readIndex(dir)
  const lines = []
  lines.push(`工作区: ${cwd}`)
  lines.push(`记忆目录: ${dir}`)
  if (existsSync(memoryFile)) {
    const st = statSync(memoryFile)
    lines.push(`MEMORY.md: 已存在，${st.size} 字节；文件时间 ${fmtTime(st.mtimeMs)}`)
  } else {
    lines.push('MEMORY.md: 尚未生成（先 collect，再 save）')
  }
  if (existsSync(coreFile)) {
    const st = statSync(coreFile)
    lines.push(`CORE.md: 已存在，${st.size} 字节；文件时间 ${fmtTime(st.mtimeMs)}（每次会话自动注入的是它）`)
  } else {
    lines.push('CORE.md: 不存在（当前回退注入 MEMORY.md，开销较大；建议 save 时写 core）')
  }
  const wp = wikiPaths(dir)
  if (existsSync(wp.root)) {
    let wpages = []
    let wclaims = []
    try { wpages = listWikiPages(dir); wclaims = readWikiClaims(dir) } catch { /* keep counts at zero */ }
    lines.push(`知识 Wiki: ${wpages.length} 页，${wclaims.length} 条 claims（${wp.root}）`)
  } else {
    lines.push('知识 Wiki: 尚未初始化（wiki_write 创建第一页）')
  }
  if (!index) {
    lines.push('会话摘要: 尚未收集（运行 action=collect）')
    return lines.join('\n')
  }
  lines.push(`会话摘要: ${(index.sessions || []).length} 个会话，生成于 ${fmtIso(index.digestsBuiltAt)}`)
  if (index.savedAt) lines.push(`MEMORY.md 最后保存: ${fmtIso(index.savedAt)}`)
  if (index.errors && index.errors.length) lines.push(`收集时跳过的会话: ${index.errors.length} 个`)
  const sessions = index.sessions || []
  if (sessions.length) {
    lines.push('会话清单（最新在前）:')
    for (const s of sessions.slice(0, 30)) {
      lines.push(`- ${s.title || '(无标题)'} | ${s.id} | 最后活动 ${fmtTime(s.lastActivity)} | 用户 ${s.userMessages} 条 | 摘要 ${s.digestChars} 字`)
    }
    if (sessions.length > 30) lines.push(`…其余 ${sessions.length - 30} 个会话省略`)
  }
  return lines.join('\n')
}

async function actionCollect(ctx, cfg, cwd, dir, exec) {
  const records = await ctx.sessionQuery.listSessions(exec.signal)
  const root = normalizeRoot(cwd)
  const excludedOrigins = new Set(cfg.excludeOrigins || [])
  const matching = records
    .filter((r) => {
      const h = r.header || {}
      if (!h.cwd || normalizeRoot(h.cwd) !== root) return false
      if (h.origin && excludedOrigins.has(h.origin)) return false
      return true
    })
    .sort((a, b) => (b.header.createdAt || 0) - (a.header.createdAt || 0))
  const selected = matching.slice(0, cfg.maxSessions)

  const sessionsDir = path.join(dir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })

  const prev = readIndex(dir)
  const index = {
    version: 1,
    workspace: cwd,
    digestsBuiltAt: new Date().toISOString(),
    savedAt: prev && prev.savedAt ? prev.savedAt : null,
    savedBySession: prev && prev.savedBySession ? prev.savedBySession : null,
    savedDigests: prev && prev.savedDigests ? prev.savedDigests : {},
    sessions: [],
    errors: [],
  }
  const parts = []
  const deltaParts = []
  const prevHashes = index.savedDigests
  const usedFiles = new Set()

  for (const record of selected) {
    const header = record.header
    const id = String(header.id)
    let surface
    try {
      surface = await ctx.sessionQuery.readSurface(header.id)
    } catch (error) {
      index.errors.push({ id, error: String(error && error.message ? error.message : error) })
      continue
    }
    let title = ''
    try {
      const t = await ctx.sessionQuery.readTitle(header.id, exec.signal)
      if (typeof t === 'string') title = t
      else if (t && typeof t === 'object') title = t.title || (t.title && t.title.title) || ''
    } catch {
      // title is optional
    }
    if (!title) {
      // Fall back to the first non-empty user prompt as a title.
      const first = (surface.events || []).find((ev) => ev.type === 'user/message')
      if (first) title = preview(textOf(first.data && first.data.content), 40)
    }
    const digest = buildDigest(id, title, header.createdAt || 0, surface.events || [], cfg)
    const digestHash = createHash('sha1').update(digest.text).digest('hex')
    const fileName = digestFileName(id)
    usedFiles.add(fileName)
    writeAtomic(path.join(sessionsDir, fileName), digest.text)
    index.sessions.push({
      id,
      title: title || '(无标题)',
      createdAt: header.createdAt || 0,
      lastActivity: digest.lastActivity,
      digestFile: fileName,
      digestChars: digest.text.length,
      digestHash,
      userMessages: digest.userMessages,
      uniquePrompts: digest.uniquePrompts,
      assistantConclusions: digest.assistantConclusions,
    })
    parts.push(digest.text)
    if (prevHashes[id] !== digestHash) deltaParts.push(digest.text)
  }

  // Remove digest files that no longer belong to any collected session.
  try {
    for (const f of readdirSync(sessionsDir)) {
      if (f.endsWith('.md') && !usedFiles.has(f)) unlinkSync(path.join(sessionsDir, f))
    }
  } catch {
    // cleanup is best-effort
  }

  let corpus = parts.join('\n\n---\n\n')
  let corpusTruncated = false
  if (corpus.length > cfg.maxCorpusChars) {
    corpus = corpus.slice(0, cfg.maxCorpusChars)
    corpusTruncated = true
  }
  const corpusPath = path.join(dir, '_corpus.md')
  writeAtomic(corpusPath, corpus + (corpusTruncated ? '\n\n…（corpus 已按长度上限截断）\n' : '\n'))
  const removed = Object.keys(prevHashes).filter((id) => !index.sessions.some((s) => s.id === id))
  const deltaSections = []
  if (deltaParts.length) deltaSections.push(deltaParts.join('\n\n---\n\n'))
  else deltaSections.push('# 增量摘要\n\n（自上次保存后没有新增或变化的会话摘要。）')
  if (removed.length) deltaSections.push(`## 已不在本工作区的会话（自上次保存后）\n- ${removed.join('\n- ')}`)
  const deltaText = `${deltaSections.join('\n\n---\n\n')}\n`
  const deltaPath = path.join(dir, '_delta.md')
  writeAtomic(deltaPath, deltaText)
  index.changedSinceLastSave = deltaParts.length
  index.removedSinceLastSave = removed.length
  writeAtomic(path.join(dir, 'index.json'), JSON.stringify(index, null, 2) + '\n')

  const lines = []
  lines.push(`已扫描工作区 ${cwd} 的会话：匹配 ${matching.length} 个顶层会话，纳入 ${index.sessions.length} 个`
    + `（已排除来源：${cfg.excludeOrigins.join('/') || '无'}；上限 ${cfg.maxSessions}）。`)
  lines.push(`生成时间：${fmtTime(Date.parse(index.digestsBuiltAt))}（北京时间）`)
  lines.push(`corpus 文件：${corpusPath}（${corpus.length} 字符${corpusTruncated ? '，已截断' : ''}）`)
  lines.push(`增量文件：${deltaPath}（${deltaParts.length} 个新增/变化会话，${deltaText.length} 字符；优先只读它来刷新 MEMORY.md）`)
  if (removed.length) lines.push(`已移除/删除的会话（自上次保存后）：${removed.join(', ')}`)
  if (index.errors.length) lines.push(`读取失败：${index.errors.map((e) => e.id).join(', ')}`)
  lines.push('会话摘要清单（最新在前）:')
  index.sessions.forEach((s, i) => {
    lines.push(`${i + 1}. ${s.title} | id=${s.id} | 最后活动 ${fmtTime(s.lastActivity)} | 用户消息 ${s.userMessages}（去重 ${s.uniquePrompts}） | 助手结论 ${s.assistantConclusions} | 摘要 ${s.digestChars} 字`)
  })
  lines.push('')
  lines.push('下一步：增量刷新只读 _delta.md（返回 0 个变化时无需刷新）；全量重建才读 _corpus.md。'
    + '先更新完整的 MEMORY.md（在现有内容上合并），再写一份精简的 CORE.md（建议 1000–2000 字，自动注入的就是它），'
    + '调用 workspace_memory(action="save", content="完整 MEMORY.md", core="精简 CORE.md")。'
    + '保存后，本工作区所有会话（包括微信渠道）在下一轮会自动加载 CORE.md；MEMORY.md 与 sessions 摘要仅按需检索。')
  return lines.join('\n')
}

function actionSave(cwd, cfg, dir, args, exec) {
  const memoryFile = path.join(dir, 'MEMORY.md')
  const coreFile = path.join(dir, cfg.coreFile || 'CORE.md')
  const hasContent = typeof args.content === 'string' && args.content.trim().length > 0
  const hasCore = typeof args.core === 'string' && args.core.trim().length > 0
  if (!hasContent && !hasCore) throw new Error('workspace_memory save: 至少提供 content 或 core 之一')
  if (!hasContent && !existsSync(memoryFile)) throw new Error('workspace_memory save: 还没有 MEMORY.md，content 不能为空')
  mkdirSync(dir, { recursive: true })
  let memoryChars = 0
  let coreChars = 0
  if (hasContent) {
    const content = args.content
    if (content.length > cfg.memoryMaxChars) {
      throw new Error(`workspace_memory save: content 过长（${content.length} 字符，上限 ${cfg.memoryMaxChars}）`)
    }
    writeAtomic(memoryFile, content.endsWith('\n') ? content : content + '\n')
    memoryChars = content.length
  }
  if (hasCore) {
    const core = args.core
    if (core.length > cfg.coreMaxChars) {
      throw new Error(`workspace_memory save: core 过长（${core.length} 字符，上限 ${cfg.coreMaxChars}）`)
    }
    writeAtomic(coreFile, core.endsWith('\n') ? core : core + '\n')
    coreChars = core.length
  }
  const index = readIndex(dir) || { version: 1, workspace: cwd, digestsBuiltAt: null, sessions: [] }
  index.savedAt = new Date().toISOString()
  index.savedBySession = exec && exec.agent ? String(exec.agent.id || '') : null
  if (hasContent && Array.isArray(index.sessions)) {
    const savedDigests = {}
    for (const s of index.sessions) {
      if (s.id && s.digestHash) savedDigests[s.id] = s.digestHash
    }
    index.savedDigests = savedDigests
  }
  writeAtomic(path.join(dir, 'index.json'), JSON.stringify(index, null, 2) + '\n')
  const parts = []
  parts.push(hasContent ? `MEMORY.md 已更新（${memoryChars} 字符）` : 'MEMORY.md 未改动')
  parts.push(hasCore ? `CORE.md 已更新（${coreChars} 字符）` : (existsSync(coreFile) ? 'CORE.md 保留现有内容' : '尚无 CORE.md（暂回退注入 MEMORY.md）'))
  if (hasContent) parts.push('已把本次摘要游标记为已合并，后续 collect 的 _delta.md 只包含新的变化')
  return `save 完成：${parts.join('；')}。${
    index.sessions && index.sessions.length ? `当前索引含 ${index.sessions.length} 个会话摘要。` : ''
  }本工作区所有会话（包括微信渠道）下一轮会自动加载自动注入文件。`
}

function actionSearch(cwd, cfg, dir, args) {
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) throw new Error('workspace_memory search: query 不能为空')
  const limit = Math.max(1, Math.min(20, Number.isInteger(args.limit) ? args.limit : 8))
  const needle = query.toLowerCase()
  const index = readIndex(dir)
  const targets = []
  const memoryFile = path.join(dir, 'MEMORY.md')
  if (existsSync(memoryFile)) targets.push({ label: 'MEMORY.md', file: memoryFile })
  for (const s of (index && index.sessions) || []) {
    const f = path.join(dir, 'sessions', s.digestFile)
    if (existsSync(f)) targets.push({ label: `${s.title || '(无标题)'} [${s.id}]`, file: f })
  }
  if (!targets.length) return '尚无记忆或会话摘要。先运行 workspace_memory(action="collect") 并 save。'
  const hits = []
  for (const target of targets) {
    let text
    try {
      text = readFileSync(target.file, 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push(`${target.label}:${i + 1}: ${truncateLine(lines[i], 300)}`)
        if (hits.length >= limit) break
      }
    }
    if (hits.length >= limit) break
  }
  if (!hits.length) return `未找到包含「${query}」的记忆内容。`
  return `检索「${query}」命中 ${hits.length} 条（最多 ${limit} 条）:\n${hits.join('\n')}`
}

function actionReadSession(cwd, cfg, dir, args) {
  const id = typeof args.session_id === 'string' ? args.session_id.trim() : ''
  if (!id) throw new Error('workspace_memory read_session: session_id 不能为空')
  const index = readIndex(dir)
  const meta = index && (index.sessions || []).find((s) => s.id === id)
  if (!meta) throw new Error(`未找到会话摘要 ${id}。请先执行 workspace_memory(action="collect")，或检查 session_id 是否准确。`)
  const file = path.join(dir, 'sessions', path.basename(meta.digestFile))
  if (!existsSync(file)) throw new Error(`摘要文件不存在：${file}。请重新运行 action="collect"。`)
  const text = readFileSync(file, 'utf8')
  return text.length > 24000 ? `${text.slice(0, 24000)}\n…（摘要过长，已截断；完整文件：${file}）` : text
}

/* ------------------------------------------------------------------ */
/* Phase 1 LLM-Wiki knowledge layer: pages, claims, links, BM25        */
/* ------------------------------------------------------------------ */

const WIKI_ENTITY_TYPES = [
  'device', 'merchant', 'store', 'user', 'ip', 'host', 'service',
  'document', 'incident', 'session', 'plugin', 'task',
]
const WIKI_ENTITY_TYPE_SET = new Set(WIKI_ENTITY_TYPES)
const WIKI_CONCEPT_TYPES = new Set(['concept', 'rule', 'policy', 'workflow'])
const WIKI_CLAIM_STATUSES = new Set(['observed', 'reported', 'inferred', 'superseded'])

function wikiPaths(dir) {
  const root = path.join(dir, 'wiki')
  return {
    root,
    schema: path.join(root, 'SCHEMA.md'),
    index: path.join(root, 'index.md'),
    log: path.join(root, 'log.md'),
    overview: path.join(root, 'overview.md'),
    claims: path.join(root, 'claims.jsonl'),
    graph: path.join(root, 'graph.json'),
  }
}

function ensureWiki(dir) {
  const p = wikiPaths(dir)
  mkdirSync(path.join(p.root, 'entities'), { recursive: true })
  mkdirSync(path.join(p.root, 'concepts'), { recursive: true })
  mkdirSync(path.join(p.root, 'sources'), { recursive: true })
  if (!existsSync(p.schema)) writeAtomic(p.schema, DEFAULT_SCHEMA)
  if (!existsSync(p.log)) writeAtomic(p.log, '# Wiki 操作日志\n\n')
  if (!existsSync(p.overview)) writeAtomic(p.overview, '# 工作区知识总览\n\n（由代理按 SCHEMA.md 维护的综合摘要；初始为空。）\n')
  if (!existsSync(p.claims)) writeAtomic(p.claims, '')
  return p
}

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/.exec(text)
  if (!m) return { meta: {}, body: text }
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const raw = line.slice(idx + 1).trim()
    let value
    try { value = JSON.parse(raw) } catch { value = raw.replace(/^"|"$/g, '') }
    meta[key] = value
  }
  return { meta, body: text.slice(m[0].length) }
}

function serializePage(meta, body) {
  const lines = ['---']
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue
    lines.push(`${key}: ${JSON.stringify(value)}`)
  }
  lines.push('---', '')
  return `${lines.join('\n')}${String(body || '').trimEnd()}\n`
}

function extractWikilinks(text) {
  const out = []
  const re = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const target = m[1].trim()
    if (target) out.push(target)
  }
  return [...new Set(out)]
}

function listWikiPages(dir) {
  const p = wikiPaths(dir)
  const pages = []
  if (!existsSync(p.root)) return pages
  const scan = (baseDir, depth) => {
    if (!existsSync(baseDir)) return
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      const full = path.join(baseDir, entry.name)
      if (entry.isDirectory()) {
        if (depth > 0) scan(full, depth - 1)
        continue
      }
      if (!entry.name.endsWith('.md')) continue
      let raw
      try { raw = readFileSync(full, 'utf8') } catch { continue }
      const { meta, body } = parseFrontmatter(raw)
      const rel = path.relative(p.root, full).replace(/\\/g, '/')
      const folder = rel.split('/')[0]
      let type = meta.type
      if (!type) {
        if (folder === 'entities') type = rel.split('/')[1] || 'entity'
        else if (folder === 'concepts') type = 'concept'
        else if (folder === 'sources') type = 'source'
        else type = 'other'
      }
      const id = typeof meta.id === 'string' && meta.id ? meta.id : path.basename(entry.name, '.md')
      if (!meta.title) {
        const heading = /^#\s+(.+)$/m.exec(body)
        meta.title = heading ? heading[1].trim() : id
      }
      if (!Array.isArray(meta.aliases)) meta.aliases = meta.aliases ? [String(meta.aliases)] : []
      if (!Array.isArray(meta.tags)) meta.tags = meta.tags ? [String(meta.tags)] : []
      pages.push({ id, type, meta: { ...meta, id }, body, rel, file: full })
    }
  }
  scan(path.join(p.root, 'entities'), 1)
  scan(path.join(p.root, 'concepts'), 0)
  scan(path.join(p.root, 'sources'), 0)
  return pages
}

function resolveWikiPage(pages, ref) {
  const r = String(ref || '').trim().toLowerCase()
  if (!r) return undefined
  const bare = r.replace(/\.md$/, '')
  return pages.find((pg) => String(pg.id).toLowerCase() === r)
    || pages.find((pg) => String(pg.rel).toLowerCase().replace(/\.md$/, '') === bare)
    || pages.find((pg) => pg.meta.aliases.some((a) => String(a).toLowerCase() === r))
    || pages.find((pg) => String(pg.meta.title || '').toLowerCase() === r)
    || pages.find((pg) => String(pg.id).toLowerCase().endsWith(`:${r}`))
}

function readWikiClaims(dir) {
  const p = wikiPaths(dir)
  if (!existsSync(p.claims)) return []
  const out = []
  for (const line of readFileSync(p.claims, 'utf8').split(/\r?\n/)) {
    const text = line.trim()
    if (!text) continue
    try {
      const claim = JSON.parse(text)
      if (claim && typeof claim === 'object') out.push(claim)
    } catch {
      // ignore malformed lines; lint reports them separately when needed
    }
  }
  return out
}

function writeWikiClaims(dir, claims) {
  const p = ensureWiki(dir)
  writeAtomic(p.claims, `${claims.map((c) => JSON.stringify(c)).join('\n')}${claims.length ? '\n' : ''}`)
}

function appendWikiLog(dir, operation, detail) {
  const p = ensureWiki(dir)
  const line = `- ${fmtTime(Date.now())} | ${operation} | ${String(detail || '').replace(/\r?\n/g, ' ')}\n`
  let existing = ''
  try { existing = readFileSync(p.log, 'utf8') } catch { existing = '# Wiki 操作日志\n\n' }
  if (!existing.endsWith('\n')) existing += '\n'
  writeAtomic(p.log, existing + line)
}

function rebuildWikiIndex(dir) {
  const p = ensureWiki(dir)
  const pages = listWikiPages(dir).sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.id).localeCompare(String(b.id)))
  const claims = readWikiClaims(dir)
  const claimBySubject = new Map()
  for (const c of claims) {
    const key = String(c.subject || '')
    claimBySubject.set(key, (claimBySubject.get(key) || 0) + 1)
  }
  const lines = []
  lines.push('# 工作区知识 Wiki 索引', '')
  lines.push(`> 自动生成 ${new Date().toISOString()}；页面 ${pages.length} 个，claims ${claims.length} 条。查询用 workspace_memory 的 wiki_search / wiki_open / wiki_neighbors。`, '')
  const groups = new Map()
  for (const pg of pages) {
    const type = String(pg.type || 'other')
    if (!groups.has(type)) groups.set(type, [])
    groups.get(type).push(pg)
  }
  for (const [type, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${type}`)
    for (const pg of list) {
      const n = claimBySubject.get(pg.id) || 0
      lines.push(`- [[${pg.id}]] — ${pg.meta.title || pg.id}（${pg.rel}${n ? `；subject claims: ${n}` : ''}）`)
    }
    lines.push('')
  }
  lines.push('## claims 状态统计')
  const counts = {}
  for (const c of claims) {
    const s = String(c.status || 'unknown')
    counts[s] = (counts[s] || 0) + 1
  }
  const countText = Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join('，')
  lines.push(countText || '（暂无 claims）', '')
  lines.push('另见 overview.md、log.md、SCHEMA.md。', '')
  writeAtomic(p.index, lines.join('\n'))

  const nodes = pages.map((pg) => ({ id: pg.id, type: pg.type, title: pg.meta.title || pg.id, rel: pg.rel, aliases: pg.meta.aliases }))
  const links = []
  for (const pg of pages) {
    for (const target of extractWikilinks(pg.body)) links.push({ from: pg.id, to: target, kind: 'link' })
  }
  const edges = claims.map((c) => ({
    claim: c.id,
    subject: c.subject,
    predicate: c.predicate,
    object: c.object,
    status: c.status,
    valid_from: c.valid_from || null,
    valid_to: c.valid_to || null,
    as_of: c.as_of || null,
    evidence: c.evidence || [],
  }))
  writeAtomic(p.graph, `${JSON.stringify({ generated_at: new Date().toISOString(), nodes, links, edges }, null, 2)}\n`)
  return { pages, claims }
}

function wikiTokenize(text) {
  const s = String(text || '').toLowerCase()
  const tokens = []
  const ascii = s.match(/[a-z0-9_]+(?:[.\-_:][a-z0-9_]+)*/g) || []
  for (const word of ascii) if (word.length >= 2) tokens.push(word)
  const cjkSegments = s.match(/[\u3400-\u9fff]+/g) || []
  for (const segment of cjkSegments) {
    for (let i = 0; i < segment.length; i += 1) {
      tokens.push(segment[i])
      if (i + 1 < segment.length) tokens.push(segment.slice(i, i + 2))
    }
  }
  return tokens
}

function bm25Scores(query, docs) {
  const qTokens = [...new Set(wikiTokenize(query))]
  const tokenized = docs.map((doc) => {
    const toks = wikiTokenize(doc.text)
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
    return { tf, len: toks.length }
  })
  const N = tokenized.length
  if (!N || !qTokens.length) return tokenized.map(() => 0)
  const avgdl = (tokenized.reduce((a, b) => a + b.len, 0) / N) || 1
  const df = new Map()
  for (const item of tokenized) {
    for (const t of qTokens) if (item.tf.has(t)) df.set(t, (df.get(t) || 0) + 1)
  }
  const k1 = 1.5
  const b = 0.75
  return tokenized.map((item) => {
    let score = 0
    for (const t of qTokens) {
      const tf = item.tf.get(t) || 0
      if (!tf) continue
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5))
      score += (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * item.len / avgdl))
    }
    return score
  })
}

function makeSnippet(text, query, max = 220) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const lower = s.toLowerCase()
  const q = String(query || '').trim().toLowerCase()
  let idx = q ? lower.indexOf(q) : -1
  if (idx < 0) {
    const toks = [...new Set(wikiTokenize(query))].filter((t) => t.length >= 2)
    for (const t of toks) {
      const i = lower.indexOf(t)
      if (i >= 0) { idx = i; break }
    }
  }
  if (idx < 0) idx = 0
  const start = Math.max(0, idx - 70)
  const slice = s.slice(start, start + max)
  return `${start > 0 ? '…' : ''}${slice}${start + max < s.length ? '…' : ''}`
}

function actionWikiSearch(cwd, cfg, dir, args) {
  const p = wikiPaths(dir)
  if (!existsSync(p.root)) return 'Wiki 尚未初始化。先用 wiki_write 创建第一个页面（规范见 .dsh-memory/wiki/SCHEMA.md），或先 collect/save。'
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) throw new Error('workspace_memory wiki_search: query 不能为空')
  const limit = Math.max(1, Math.min(20, Number.isInteger(args.limit) ? args.limit : 8))
  const pages = listWikiPages(dir)
  const claims = readWikiClaims(dir)
  const docs = []
  for (const pg of pages) {
    const text = `${pg.id} ${pg.meta.title || ''} ${(pg.meta.aliases || []).join(' ')} ${pg.type} ${pg.body}`
    docs.push({ kind: 'page', id: pg.id, title: pg.meta.title || pg.id, type: pg.type, rel: pg.rel, text })
  }
  for (const c of claims) {
    const text = `${c.subject} ${c.predicate} ${c.object} ${c.notes || ''} ${Array.isArray(c.evidence) ? c.evidence.join(' ') : ''}`
    docs.push({ kind: 'claim', id: c.id || '', title: `${c.subject} —${c.predicate}→ ${c.object}`, text, claim: c })
  }
  const scores = bm25Scores(query, docs)
  const q = query.toLowerCase()
  const ranked = docs.map((doc, i) => {
    let score = scores[i]
    if (doc.text.toLowerCase().includes(q)) score += q.length >= 2 ? 12 : 2
    if (String(doc.id).toLowerCase().includes(q) || String(doc.title).toLowerCase().includes(q)) score += 6
    return { doc, score }
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
  if (!ranked.length) return `Wiki 中未找到与「${query}」相关的页面或 claims。`
  const lines = [`Wiki 检索「${query}」命中 ${ranked.length} 条（BM25+精确匹配，按分数排序）:`]
  for (const { doc, score } of ranked) {
    if (doc.kind === 'page') {
      lines.push(`[page] ${doc.id} | ${doc.type} | ${doc.title} | score ${score.toFixed(2)} | ${doc.rel}`)
      lines.push(`  ${makeSnippet(doc.text, query)}`)
    } else {
      const c = doc.claim
      lines.push(`[claim] ${c.id} | ${c.subject} —${c.predicate}→ ${truncateLine(String(c.object), 180)} | ${c.status || 'unknown'} | as_of ${c.as_of || '未记'} | score ${score.toFixed(2)}`)
      if (Array.isArray(c.evidence) && c.evidence.length) lines.push(`  evidence: ${c.evidence.join('; ')}`)
      if (c.notes) lines.push(`  note: ${truncateLine(String(c.notes), 160)}`)
    }
  }
  lines.push('', '用 wiki_open(id) 读整页，用 wiki_neighbors(id) 看图关系。')
  return lines.join('\n')
}

function actionWikiOpen(cwd, cfg, dir, args) {
  const p = ensureWiki(dir)
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  if (!ref) throw new Error('workspace_memory wiki_open: id 不能为空（如 device:HKXJ5Y4J3W，或 index/log/overview/schema）')
  const special = { index: p.index, log: p.log, overview: p.overview, schema: p.schema }
  const sp = special[ref.toLowerCase()]
  if (sp) {
    if (!existsSync(sp)) rebuildWikiIndex(dir)
    const text = existsSync(sp) ? readFileSync(sp, 'utf8') : ''
    return text.length > 24000 ? `${text.slice(0, 24000)}\n…（已截断，完整文件：${sp}）` : text
  }
  const pages = listWikiPages(dir)
  const pg = resolveWikiPage(pages, ref)
  if (!pg) return `未找到页面 ${ref}。可先用 wiki_search 找规范 ID；现有页面：${pages.slice(0, 20).map((x) => x.id).join(', ') || '（空）'}`
  const claims = readWikiClaims(dir).filter((c) => c.subject === pg.id || c.object === pg.id || pg.meta.aliases.includes(c.subject) || pg.meta.aliases.includes(c.object))
  const raw = readFileSync(pg.file, 'utf8')
  const lines = [`页面: ${pg.id} | 类型: ${pg.type} | 文件: ${pg.rel} | 相关 claims: ${claims.length} 条`, '---', raw.trimEnd()]
  if (claims.length) {
    lines.push('---', '相关 claims（最多 15 条）:')
    for (const c of claims.slice(0, 15)) lines.push(`- ${c.id} | ${c.subject} —${c.predicate}→ ${truncateLine(String(c.object), 160)} | ${c.status} | as_of ${c.as_of || '未记'}`)
    if (claims.length > 15) lines.push(`…其余 ${claims.length - 15} 条省略`)
  }
  const text = lines.join('\n')
  return text.length > 24000 ? `${text.slice(0, 24000)}\n…（已截断）` : text
}

function actionWikiNeighbors(cwd, cfg, dir, args) {
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  if (!ref) throw new Error('workspace_memory wiki_neighbors: id 不能为空')
  const pages = listWikiPages(dir)
  const pg = resolveWikiPage(pages, ref)
  const claims = readWikiClaims(dir)
  const refs = new Set()
  if (pg) {
    refs.add(String(pg.id).toLowerCase())
    for (const a of pg.meta.aliases) refs.add(String(a).toLowerCase())
    refs.add(String(pg.meta.title || '').toLowerCase())
  }
  refs.add(ref.toLowerCase())
  const outgoing = pg ? extractWikilinks(pg.body) : []
  const backlinks = []
  if (pg) {
    for (const other of pages) {
      if (other.id === pg.id) continue
      if (extractWikilinks(other.body).some((t) => refs.has(t.toLowerCase()) || t.toLowerCase() === String(pg.id).toLowerCase())) backlinks.push(other.id)
    }
  }
  const relatedClaims = claims.filter((c) => refs.has(String(c.subject || '').toLowerCase()) || refs.has(String(c.object || '').toLowerCase()))
  const lines = []
  if (pg) lines.push(`实体: ${pg.id} | ${pg.type} | ${pg.meta.title || pg.id} (${pg.rel})`)
  else lines.push(`未找到规范页面 ${ref}；仅按字面匹配 claims。`)
  lines.push(`出链 (${outgoing.length}): ${outgoing.join(', ') || '无'}`)
  lines.push(`入链 (${backlinks.length}): ${backlinks.join(', ') || '无'}`)
  lines.push(`相关 claims (${relatedClaims.length}):`)
  for (const c of relatedClaims.slice(0, 60)) {
    const object = truncateLine(String(c.object), 180)
    lines.push(`- ${c.id} | ${c.subject} —${c.predicate}→ ${object} | ${c.status || 'unknown'} | conf ${c.confidence ?? '?'} | as_of ${c.as_of || '未记'} | sup ${c.supersedes || '-'} | ev ${Array.isArray(c.evidence) ? c.evidence.join('; ') : ''}`)
  }
  if (relatedClaims.length > 60) lines.push(`…其余 ${relatedClaims.length - 60} 条省略`)
  lines.push('', '提示：claims 是派生知识，不是操作授权；执行前必须核实实时状态。')
  return lines.join('\n')
}

function actionWikiWrite(cwd, cfg, dir, args) {
  const payload = args.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('workspace_memory wiki_write: payload 必须是对象')
  const id = typeof payload.id === 'string' ? payload.id.trim() : ''
  if (!id) throw new Error('workspace_memory wiki_write: payload.id 不能为空（如 device:HKXJ5Y4J3W）')
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : id
  const body = typeof payload.content === 'string' ? payload.content.trim() : ''
  if (!body) throw new Error('workspace_memory wiki_write: payload.content 不能为空（页面 Markdown 正文）')
  const prefix = id.includes(':') ? id.slice(0, id.indexOf(':')) : ''
  const type = typeof payload.type === 'string' && payload.type.trim() ? payload.type.trim() : prefix
  if (!WIKI_ENTITY_TYPE_SET.has(type) && !WIKI_CONCEPT_TYPES.has(type) && type !== 'source') {
    throw new Error(`workspace_memory wiki_write: 未知页面类型 "${type}"。实体类型: ${WIKI_ENTITY_TYPES.join(', ')}；概念类型: concept/rule/policy/workflow/source`)
  }
  const expectedPrefix = WIKI_CONCEPT_TYPES.has(type) ? 'concept' : type
  if (!id.startsWith(`${expectedPrefix}:`)) throw new Error(`workspace_memory wiki_write: id "${id}" 应以 "${expectedPrefix}:" 开头（type="${type}"）`)
  const p = ensureWiki(dir)
  const pages = listWikiPages(dir)
  const existing = pages.find((pg) => pg.id.toLowerCase() === id.toLowerCase())
  let rel
  if (existing) rel = existing.rel
  else {
    const slugRaw = typeof payload.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : id.slice(id.indexOf(':') + 1)
    const slug = slugRaw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'page'
    if (WIKI_ENTITY_TYPE_SET.has(type)) rel = `entities/${type}/${slug}.md`
    else if (WIKI_CONCEPT_TYPES.has(type)) rel = `concepts/${slug}.md`
    else rel = `sources/${slug}.md`
    if (pages.some((pg) => pg.rel.toLowerCase() === rel.toLowerCase())) {
      rel = rel.replace(/\.md$/, `-${createHash('sha1').update(id).digest('hex').slice(0, 6)}.md`)
    }
  }
  const file = path.join(p.root, rel)
  const now = new Date().toISOString()
  const meta = {
    id,
    type,
    title,
    aliases: Array.isArray(payload.aliases) ? payload.aliases.map(String) : (existing ? existing.meta.aliases : []),
    tags: Array.isArray(payload.tags) ? payload.tags.map(String) : (existing ? existing.meta.tags : []),
    created_at: existing && existing.meta.created_at ? existing.meta.created_at : now,
    updated_at: now,
  }
  writeAtomic(file, serializePage(meta, body))
  appendWikiLog(dir, existing ? 'wiki_update' : 'wiki_create', `${id} → ${rel} (${body.length} chars)`)
  const { pages: allPages, claims } = rebuildWikiIndex(dir)
  return `wiki_write 完成：${existing ? '已更新' : '已创建'} ${id}（${rel}，正文 ${body.length} 字符）。当前 wiki：${allPages.length} 页，${claims.length} 条 claims。已重建 index.md / graph.json 并追加 log.md。`
}

function actionWikiClaim(cwd, cfg, dir, args) {
  const payload = args.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('workspace_memory wiki_claim: payload 必须是对象')
  const subject = typeof payload.subject === 'string' ? payload.subject.trim() : ''
  const predicate = typeof payload.predicate === 'string' ? payload.predicate.trim() : ''
  const object = typeof payload.object === 'string' ? payload.object.trim() : ''
  if (!subject || !predicate || !object) throw new Error('workspace_memory wiki_claim: payload 需要 subject、predicate、object')
  const status = typeof payload.status === 'string' && payload.status.trim() ? payload.status.trim() : 'reported'
  if (!WIKI_CLAIM_STATUSES.has(status)) throw new Error('workspace_memory wiki_claim: status 只能是 observed/reported/inferred/superseded')
  let confidence = typeof payload.confidence === 'number' && Number.isFinite(payload.confidence) ? payload.confidence : 0.8
  confidence = Math.max(0, Math.min(1, confidence))
  let evidence = payload.evidence
  if (typeof evidence === 'string') evidence = [evidence]
  if (!Array.isArray(evidence)) evidence = []
  evidence = evidence.map((x) => String(x)).filter((x) => x.trim().length > 0)
  const now = new Date().toISOString()
  const asOf = typeof payload.as_of === 'string' && payload.as_of.trim() ? payload.as_of.trim() : now
  const claim = {
    id: '',
    subject,
    predicate,
    object,
    status,
    confidence,
    valid_from: typeof payload.valid_from === 'string' && payload.valid_from.trim() ? payload.valid_from.trim() : null,
    valid_to: typeof payload.valid_to === 'string' && payload.valid_to.trim() ? payload.valid_to.trim() : null,
    as_of: asOf,
    evidence,
    notes: typeof payload.notes === 'string' ? payload.notes.trim() : '',
    supersedes: typeof payload.supersedes === 'string' ? payload.supersedes.trim() : null,
    created_at: now,
    updated_at: now,
  }
  claim.id = `claim-${createHash('sha1').update([subject, predicate, object, status, asOf].join('|')).digest('hex').slice(0, 10)}`
  ensureWiki(dir)
  const claims = readWikiClaims(dir)
  const duplicate = claims.find((c) => c.id === claim.id)
  if (duplicate) return `该 claim 已存在，未重复写入：${claim.id} | ${subject} —${predicate}→ ${object} (${status}, as_of ${asOf})`
  let supersededNote = ''
  if (claim.supersedes) {
    const old = claims.find((c) => c.id === claim.supersedes)
    if (old) {
      if (!old.valid_to) old.valid_to = now
      old.status = 'superseded'
      old.superseded_by = claim.id
      old.updated_at = now
      supersededNote = `；已把 ${old.id} 标为 superseded`
    } else supersededNote = `；注意：未找到 supersedes=${claim.supersedes}`
  }
  claims.push(claim)
  writeWikiClaims(dir, claims)
  appendWikiLog(dir, 'wiki_claim', `${claim.id} | ${subject} —${predicate}→ ${object} (${status})${claim.supersedes ? `; supersedes ${claim.supersedes}` : ''}`)
  const { pages, claims: allClaims } = rebuildWikiIndex(dir)
  const pageExists = pages.some((pg) => pg.id === subject || pg.meta.aliases.includes(subject))
  const warns = []
  if (!evidence.length) warns.push('claim 没有 evidence（wiki_lint 会提示）')
  if (!pageExists) warns.push(`subject 页面 ${subject} 尚不存在（wiki_write 补建）`)
  return `claim 已写入：${claim.id} | ${subject} —${predicate}→ ${object} | ${status} | conf ${confidence} | as_of ${asOf}${supersededNote}。当前 ${allClaims.length} 条 claims。${warns.length ? `提醒：${warns.join('；')}。` : ''}`
}

function actionWikiLint(cwd, cfg, dir) {
  ensureWiki(dir)
  const pages = listWikiPages(dir)
  const claims = readWikiClaims(dir)
  const issues = []
  const add = (kind, text) => issues.push(`[${kind}] ${text}`)
  const idMap = new Map()
  const aliasMap = new Map()
  for (const pg of pages) {
    const key = pg.id.toLowerCase()
    if (idMap.has(key)) add('duplicate-id', `${pg.id} 出现在 ${idMap.get(key)} 与 ${pg.rel}`)
    else idMap.set(key, pg.rel)
    for (const alias of pg.meta.aliases) {
      const k = String(alias).toLowerCase()
      if (aliasMap.has(k) && aliasMap.get(k) !== pg.id) add('duplicate-alias', `别名 ${alias} 同时属于 ${aliasMap.get(k)} 与 ${pg.id}`)
      else aliasMap.set(k, pg.id)
    }
  }
  const inbound = new Map()
  for (const pg of pages) {
    const body = pg.body || ''
    if (body.trim().length < 10) add('empty-page', `${pg.id} 正文过短`)
    if (body.trim().length > 0 && !/^#\s+/m.test(body)) add('no-heading', `${pg.id} 缺少一级标题`)
    for (const target of extractWikilinks(body)) {
      const resolved = resolveWikiPage(pages, target)
      if (!resolved) add('broken-link', `${pg.id} → [[${target}]] 未解析`)
      else inbound.set(resolved.id.toLowerCase(), (inbound.get(resolved.id.toLowerCase()) || 0) + 1)
    }
  }
  const activeGroups = new Map()
  const now = Date.now()
  const staleMs = (cfg.wikiStaleDays || 30) * 24 * 60 * 60 * 1000
  const referencedByClaim = new Set()
  for (const c of claims) {
    if (!WIKI_CLAIM_STATUSES.has(c.status)) add('bad-status', `${c.id} status=${c.status}`)
    if (!Array.isArray(c.evidence) || !c.evidence.length) add('no-evidence', `${c.id} 缺少 evidence`)
    const subject = String(c.subject || '')
    referencedByClaim.add(subject.toLowerCase())
    referencedByClaim.add(String(c.object || '').toLowerCase())
    if (!resolveWikiPage(pages, subject)) add('missing-subject-page', `${c.id} 的 subject ${subject} 没有对应页面`)
    const active = c.status !== 'superseded' && c.status !== 'retracted' && (!c.valid_to || Date.parse(c.valid_to) > now)
    if (!active) continue
    const gkey = `${c.subject}||${c.predicate}`
    if (!activeGroups.has(gkey)) activeGroups.set(gkey, [])
    activeGroups.get(gkey).push(c)
    const asOfMs = Date.parse(c.as_of || '')
    if (c.status === 'observed' && Number.isFinite(asOfMs) && now - asOfMs > staleMs) {
      add('stale-observed', `${c.id} ${c.subject} ${c.predicate}=${truncateLine(String(c.object), 80)} 的 as_of=${c.as_of} 超过 ${cfg.wikiStaleDays || 30} 天，执行前请复核`)
    }
  }
  for (const [gkey, list] of activeGroups.entries()) {
    const objects = new Set(list.map((c) => String(c.object)))
    if (objects.size > 1) {
      const [subject, predicate] = gkey.split('||')
      add('conflict', `${subject} 的 ${predicate} 存在 ${objects.size} 个不同且同时有效的值：${[...objects].map((o) => truncateLine(o, 60)).join(' / ')}；请新增带 supersedes 的 claim 解决`)
    }
  }
  for (const pg of pages) {
    const k = pg.id.toLowerCase()
    const hasInbound = (inbound.get(k) || 0) > 0
    const aliasRef = pg.meta.aliases.some((a) => referencedByClaim.has(String(a).toLowerCase())) || referencedByClaim.has(k)
    const outgoing = extractWikilinks(pg.body).length
    if (!hasInbound && !aliasRef && outgoing === 0 && pages.length > 1) add('orphan', `${pg.id} 没有入链、出链或 claim 引用`)
  }
  const lines = []
  lines.push(`Wiki Lint：${pages.length} 个页面，${claims.length} 条 claims，发现 ${issues.length} 个问题。`)
  if (claims.length) {
    lines.push(`- 页面链接数：${pages.reduce((a, pg) => a + extractWikilinks(pg.body).length, 0)}；claims 中有 evidence 的：${claims.filter((c) => Array.isArray(c.evidence) && c.evidence.length).length}`)
  }
  if (issues.length) {
    lines.push('')
    for (const issue of issues.slice(0, 100)) lines.push(`- ${issue}`)
    if (issues.length > 100) lines.push(`…其余 ${issues.length - 100} 个问题省略`)
  } else {
    lines.push('Lint 通过：未发现坏链、孤立页、缺证据、冲突或过期断言。')
  }
  lines.push('', '提示：lint 是确定性检查；判断 claim 真假仍需回到来源与实时系统核实。')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* prompt injection                                                    */
/* ------------------------------------------------------------------ */

function renderPromptSection(ctx, cfg, assembly) {
  const session = assembly && assembly.session
  if (!session) return ''
  const cwd = sessionCwd(ctx, session)
  if (!cwd) return ''
  const dir = path.join(path.resolve(cwd), cfg.memoryDir)
  const corePath = path.join(dir, cfg.coreFile || 'CORE.md')
  const memoryFile = path.join(dir, 'MEMORY.md')
  let injectPath = corePath
  let content = ''
  try { content = readFileSync(corePath, 'utf8').trim() } catch { /* fall back to MEMORY.md */ }
  let isCore = true
  if (!content) {
    isCore = false
    injectPath = memoryFile
    try {
      content = readFileSync(memoryFile, 'utf8').trim()
    } catch {
      return ''
    }
  }
  if (!content) return ''
  const mtime = statSync(injectPath).mtimeMs
  const truncated = content.length > cfg.promptMaxChars
  const shown = truncated ? content.slice(0, cfg.promptMaxChars) : content
  const lines = [
    isCore ? '## 工作区核心记忆（跨会话、跨渠道共享）' : '## 工作区长期记忆（跨会话、跨渠道共享）',
    `以下内容由 workspace-memory 插件注入，${isCore ? '是本工作区的精简核心记忆' : '是完整长期记忆（尚无 CORE.md，开销较大）'}，最后写入：${fmtTime(mtime)}（北京时间）。完整记忆与历史会话摘要按需检索；涉及实时状态、数据修改或外部系统操作前，先用工具核实。`,
    `核心文件：${corePath}${isCore ? '' : '（不存在）'}；完整记忆：${memoryFile}`,
  ]
  if (truncated) lines.push('（以下内容已按长度上限截断；完整内容请读取文件或用 workspace_memory 检索。）')
  lines.push('', shown, '')
  lines.push('按需使用 `workspace_memory`：`search` 查细节（不要默认整篇读取或每次刷新）；`read_session` 看单个会话摘要；实体/事件/规则用 `wiki_search` / `wiki_open` / `wiki_neighbors`，写入知识 wiki 用 `wiki_write` / `wiki_claim`，自检 `wiki_lint`（规范见 .dsh-memory/wiki/SCHEMA.md）。用户要求更新或阶段结束时：`collect` → 优先只读增量 `_delta.md`（全量重建才读 `_corpus.md`）→ `save(content=完整 MEMORY.md, core=精简 CORE.md)`。不要把记忆里没有的内容说成事实。')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* digest building                                                     */
/* ------------------------------------------------------------------ */

function buildDigest(sessionId, title, createdAt, events, cfg) {
  const prompts = []
  const promptIndex = new Map()
  const conclusions = []
  const toolCounts = new Map()
  const files = new Map()
  let lastActivity = createdAt
  let userMessages = 0

  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue
    const t = typeof ev.time === 'number' ? ev.time : 0
    if (t > lastActivity) lastActivity = t
    if (ev.type === 'user/message') {
      const msg = ev.data || {}
      if (msg.source && msg.source.kind && msg.source.kind !== 'user') continue
      const text = textOf(msg.content)
      if (!text) continue
      userMessages += 1
      const key = normalizeKey(text)
      const existing = promptIndex.get(key)
      if (existing) {
        existing.count += 1
        existing.lastAt = t
      } else {
        const item = { text, firstAt: t, lastAt: t, count: 1 }
        promptIndex.set(key, item)
        prompts.push(item)
      }
      continue
    }
    if (ev.type === 'assistant/message') {
      const msg = (ev.data && ev.data.message) || {}
      const content = Array.isArray(msg.content) ? msg.content : []
      let hasToolCall = false
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'tool-call') {
          hasToolCall = true
          const toolName = String(block.name || 'unknown')
          toolCounts.set(toolName, (toolCounts.get(toolName) || 0) + 1)
          collectPaths(toolName, block.arguments, files)
        }
      }
      const text = textOf(content)
      if (text && !hasToolCall) conclusions.push({ text, time: t })
    }
  }

  const promptWindow = takeWindow(prompts, cfg.maxPromptsPerSession)
  const conclusionWindow = takeWindow(conclusions, cfg.maxConclusionsPerSession)

  const lines = []
  lines.push(`# 会话：${title || '(无标题)'}`)
  lines.push(`- 会话 ID: ${sessionId}`)
  lines.push(`- 创建时间: ${fmtTime(createdAt)}`)
  lines.push(`- 最后活动: ${fmtTime(lastActivity)}`)
  lines.push(`- 用户消息: ${userMessages}（去重后 ${prompts.length}）`)
  lines.push(`- 助手文本结论: ${conclusions.length}`)
  if (toolCounts.size) {
    const top = [...toolCounts.entries()].sort((a, b) => b[1] - a[1])
      .map(([n, c]) => `${n}×${c}`).join(', ')
    lines.push(`- 工具调用: ${top}`)
  }

  if (promptWindow.tail.length) {
    lines.push('', '## 用户输入（最近，倒序）')
    for (const p of promptWindow.tail.slice().reverse()) lines.push(formatPrompt(p, cfg))
  }
  if (promptWindow.head.length) {
    lines.push('', '## 用户输入（早期，正序）')
    for (const p of promptWindow.head) lines.push(formatPrompt(p, cfg))
  }
  if (promptWindow.omitted > 0) lines.push(`（中间省略 ${promptWindow.omitted} 条用户输入）`)

  if (conclusionWindow.tail.length) {
    lines.push('', '## 助手结论（最近，倒序）')
    for (const c of conclusionWindow.tail.slice().reverse()) {
      lines.push(`- [${fmtTime(c.time)}] ${preview(flat(c.text), cfg.maxConclusionPreviewChars)}`)
    }
  }
  if (conclusionWindow.head.length) {
    lines.push('', '## 助手结论（早期，正序）')
    for (const c of conclusionWindow.head) {
      lines.push(`- [${fmtTime(c.time)}] ${preview(flat(c.text), cfg.maxConclusionPreviewChars)}`)
    }
  }
  if (conclusionWindow.omitted > 0) lines.push(`（中间省略 ${conclusionWindow.omitted} 条助手结论）`)

  if (files.size) {
    lines.push('', '## 写入/编辑相关文件（从工具调用推断，可能不完整）')
    for (const f of [...files.keys()].slice(0, cfg.maxFilesListed)) lines.push(`- ${f}`)
    if (files.size > cfg.maxFilesListed) lines.push(`…其余 ${files.size - cfg.maxFilesListed} 个省略`)
  }

  let text = lines.join('\n')
  if (text.length > cfg.sessionDigestMaxChars) {
    text = `${text.slice(0, Math.max(0, cfg.sessionDigestMaxChars - 60))}\n\n…（摘要已按长度上限截断；完整会话可用 session_query/read 工具查询）`
  }
  return {
    text: text + '\n',
    lastActivity,
    userMessages,
    uniquePrompts: prompts.length,
    assistantConclusions: conclusions.length,
  }
}

function formatPrompt(p, cfg) {
  const suffix = p.count > 1 ? `（同类出现 ${p.count} 次）` : ''
  return `- [${fmtTime(p.firstAt)}] ${preview(flat(p.text), cfg.maxPromptPreviewChars)}${suffix}`
}

function takeWindow(items, max) {
  if (items.length <= max) return { head: items, tail: [], omitted: 0 }
  const headCount = Math.max(1, Math.floor(max / 4))
  const tailCount = Math.max(1, max - headCount)
  return {
    head: items.slice(0, headCount),
    tail: items.slice(-tailCount),
    omitted: items.length - headCount - tailCount,
  }
}

function collectPaths(toolName, rawArgs, files) {
  const lower = String(toolName).toLowerCase()
  if (!/(write|edit|patch|present|save|convert|render)/.test(lower)) return
  let args = rawArgs
  if (typeof args === 'string') {
    const raw = args
    try {
      args = JSON.parse(raw)
    } catch {
      args = { __raw: raw }
    }
  }
  if (typeof args === 'string') args = { __raw: args }
  if (!args || typeof args !== 'object') return
  const add = (p) => {
    if (typeof p !== 'string') return
    const v = p.trim()
    if (!v || v.length > 400) return
    if (/^(https?:|data:)/i.test(v)) return
    if (!/[\\/]|\.\w{1,8}$/.test(v)) return
    files.set(v, (files.get(v) || 0) + 1)
  }
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'target', 'file', 'filename', 'filePathOrDirectory']) {
    if (typeof args[key] === 'string') add(args[key])
  }
  if (Array.isArray(args.files)) {
    for (const f of args.files) {
      if (typeof f === 'string') add(f)
      else if (f && typeof f === 'object' && typeof f.path === 'string') add(f.path)
    }
  }
  const patchTexts = []
  for (const key of ['__raw', 'input', 'patch', 'content']) {
    if (typeof args[key] === 'string') patchTexts.push(args[key])
  }
  for (const patchText of patchTexts) {
    const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm
    let m
    while ((m = re.exec(patchText)) !== null) add(m[1])
    // Some apply_patch inputs are a JSON array of raw patch strings.
    if (/^\s*\[/.test(patchText)) {
      try {
        const arr = JSON.parse(patchText)
        if (Array.isArray(arr)) for (const s of arr) if (typeof s === 'string') scanPatch(s, add)
      } catch {
        // ignore
      }
    }
  }
}

function scanPatch(text, add) {
  const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm
  let m
  while ((m = re.exec(text)) !== null) add(m[1])
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[图片]')
    else if (block.type === 'file') {
      const n = block.attachment && block.attachment.name
      parts.push(n ? `[文件:${n}]` : '[文件]')
    }
  }
  return flat(parts.join(''))
}

function flat(text) {
  return String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
}

function normalizeKey(text) {
  return flat(text).replace(/\s+/g, ' ').toLowerCase()
}

function preview(text, max) {
  const s = flat(text)
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1))}…`
}

function truncateLine(line, max) {
  const s = String(line || '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/* ------------------------------------------------------------------ */
/* storage helpers                                                     */
/* ------------------------------------------------------------------ */

function readIndex(dir) {
  try {
    const index = JSON.parse(readFileSync(path.join(dir, 'index.json'), 'utf8'))
    if (!index || typeof index !== 'object') return null
    if (!Array.isArray(index.sessions)) index.sessions = []
    return index
  } catch {
    return null
  }
}

function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, text, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    try {
      writeFileSync(file, text, 'utf8')
    } finally {
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  }
}

function digestFileName(id) {
  const hash = createHash('sha1').update(id).digest('hex').slice(0, 8)
  const base = id.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'session'
  return `${base}-${hash}.md`
}

function normalizeRoot(p) {
  return path.resolve(String(p)).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
}

const TIME_FORMATTER = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
})

function fmtTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '未知'
  try {
    return TIME_FORMATTER.format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}

function fmtIso(iso) {
  if (!iso) return '未知'
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? fmtTime(ms) : String(iso)
}
