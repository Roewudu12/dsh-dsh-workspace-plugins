import { pathToFileURL, fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(path.join(here, '..', 'index.js')).href)
let toolDef
const ctx = {
  tools: { register(t) { toolDef = t; return () => {} } },
  systemPrompt: { section() { return () => {} } },
}
mod.apply(ctx, { memoryDir: '.dsh-memory' })

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-memory-selftest-'))
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ } })
const exec = { agent: { id: 'selftest', session: { header: { cwd: root } } }, signal: new AbortController().signal }
const call = (args) => toolDef.execute(args, exec)
const out = []
const check = (name, cond, detail) => { out.push(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); if (!cond) process.exitCode = 1 }

const write1 = await call({ action: 'wiki_write', payload: { id: 'concept:test-rule', type: 'concept', title: '测试规则', content: '# 测试规则\n\n状态规则样例。\n' } })
check('wiki_write creates page', write1.includes('已创建'), write1)
const lint0 = await call({ action: 'wiki_lint' })
check('initial lint clean', lint0.includes('发现 0 个问题'), lint0.split('\n')[0])

const claimA = await call({ action: 'wiki_claim', payload: { subject: 'concept:test-rule', predicate: 'has_status', object: 'v1', status: 'observed', confidence: 0.9, as_of: '2026-12-27T00:00:00Z', evidence: ['session:s1'] } })
const idA = (claimA.match(/claim-[0-9a-f]{10}/) || [])[0]
check('claim A written', Boolean(idA), claimA)
const lintA = await call({ action: 'wiki_lint' })
check('lint clean after claim A', lintA.includes('发现 0 个问题'), lintA.split('\n')[0])

const claimB = await call({ action: 'wiki_claim', payload: { subject: 'concept:test-rule', predicate: 'has_status', object: 'v2', status: 'observed', confidence: 0.9, as_of: '2026-12-27T00:01:00Z', evidence: ['session:s2'] } })
const idB = (claimB.match(/claim-[0-9a-f]{10}/) || [])[0]
check('claim B written', Boolean(idB), claimB)
const lintConflict = await call({ action: 'wiki_lint' })
check('conflict detected between v1 and v2', lintConflict.includes('[conflict]'), lintConflict)

const claimC = await call({ action: 'wiki_claim', payload: { subject: 'concept:test-rule', predicate: 'has_status', object: 'v2', status: 'inferred', confidence: 0.8, as_of: '2026-12-27T00:02:00Z', evidence: ['session:s3'], supersedes: idA } })
check('supersedes processed', claimC.includes(`已把 ${idA} 标为 superseded`), claimC)
const claims = fs.readFileSync(root + '/.dsh-memory/wiki/claims.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const oldA = claims.find((c) => c.id === idA)
check('old claim marked superseded', oldA && oldA.status === 'superseded' && Boolean(oldA.valid_to) && oldA.superseded_by, JSON.stringify(oldA))
const lintResolved = await call({ action: 'wiki_lint' })
check('lint clean after supersede', lintResolved.includes('发现 0 个问题'), lintResolved)
check('same v2 object has no conflict', !lintResolved.includes('[conflict]'), lintResolved)

const writeBad = await call({ action: 'wiki_write', payload: { id: 'concept:test-broken', type: 'concept', title: '坏链测试', content: '# 坏链测试\n\n[[missing:page]]\n' } })
const lintBroken = await call({ action: 'wiki_lint' })
check('broken wikilink detected', lintBroken.includes('[broken-link]'), lintBroken)

const search = await call({ action: 'wiki_search', query: 'v2', limit: 5 })
check('BM25/exact search finds claims', search.includes('concept:test-rule') && search.includes('claim'), search)
const neighbors = await call({ action: 'wiki_neighbors', id: 'concept:test-rule' })
check('neighbors lists related claims', neighbors.includes('相关 claims (3)') || neighbors.includes('相关 claims'), neighbors)
const opened = await call({ action: 'wiki_open', id: 'concept:test-rule' })
check('wiki_open reads page', opened.includes('# 测试规则') && opened.includes('claim-'), opened)

console.log(out.join('\n'))
