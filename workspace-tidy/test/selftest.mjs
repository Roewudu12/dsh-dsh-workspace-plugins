// Deterministic self-test for the workspace-tidy rules, move engine, log and undo.
// Run: ELECTRON_RUN_AS_NODE=1 <DSH_NODE_EXECUTABLE> test/selftest.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULTS, actionStatus, actionUndo, commitTidy, normalizeConfig, planMoves, tidyRoot,
} from '../index.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-tidy-'))
try {
  const cfg = normalizeConfig({})
  const now = new Date(2026, 11, 27, 16, 30)
  const all = [
    'new_script.sh', '监管锁安全巡检报告_20261227_0200.pdf', '专题报告.docx',
    'data.bin', 'package.json', '.hidden.sh', 'existing.sh',
  ]
  for (const name of all) writeFileSync(path.join(root, name), `content:${name}`)

  // 1. Rule planning: only matching, unprotected, non-hidden files move.
  const plan = planMoves(
    root,
    ['new_script.sh', '监管锁安全巡检报告_20261227_0200.pdf', '专题报告.docx', 'data.bin', 'package.json', '.hidden.sh'],
    cfg, now, new Set(),
  )
  assert.deepEqual(Object.fromEntries(plan.moves.map((m) => [m.name, m.dir])), {
    'new_script.sh': '归档/脚本/202612',
    '专题报告.docx': '归档/专题报告/202612',
    '监管锁安全巡检报告_20261227_0200.pdf': '归档/巡检报告/202612',
  })
  assert.deepEqual(Object.fromEntries(plan.skipped.map((s) => [s.name, s.reason])), {
    'data.bin': 'no-rule',
    'package.json': 'protected',
    '.hidden.sh': 'hidden-or-path',
  })

  // 2. Referenced files stay in the root.
  const planRef = planMoves(root, ['new_script.sh'], cfg, now, new Set(['new_script.sh']))
  assert.equal(planRef.moves.length, 0)
  assert.equal(planRef.skipped[0].reason, 'referenced')

  // 3. tidyRoot moves and avoids overwriting an existing archive file.
  mkdirSync(path.join(root, '归档', '脚本', '202612'), { recursive: true })
  writeFileSync(path.join(root, '归档', '脚本', '202612', 'new_script.sh'), 'old-archive')
  const result = tidyRoot(
    root,
    ['new_script.sh', '专题报告.docx', '监管锁安全巡检报告_20261227_0200.pdf'],
    { sessionId: 's1', turn: 1 }, cfg, now,
  )
  assert.equal(result.moved.length, 3)
  assert.equal(existsSync(path.join(root, 'new_script.sh')), false)
  assert.equal(existsSync(path.join(root, '专题报告.docx')), false)
  assert.equal(existsSync(path.join(root, '监管锁安全巡检报告_20261227_0200.pdf')), false)
  assert.equal(readFileSync(path.join(root, '归档', '脚本', '202612', 'new_script.sh'), 'utf8'), 'old-archive')
  assert.equal(readFileSync(path.join(root, '归档', '脚本', '202612', 'new_script-2.sh'), 'utf8'), 'content:new_script.sh')
  assert.equal(readFileSync(path.join(root, '归档', '专题报告', '202612', '专题报告.docx'), 'utf8'), 'content:专题报告.docx')
  assert.equal(readFileSync(path.join(root, '归档', '巡检报告', '202612', '监管锁安全巡检报告_20261227_0200.pdf'), 'utf8'), 'content:监管锁安全巡检报告_20261227_0200.pdf')
  assert.equal(existsSync(path.join(root, 'existing.sh')), true)

  // 4. commitTidy writes the log and the last-run summary.
  const summary = commitTidy(root, cfg, now, result, { sessionId: 's1', turn: 1 })
  assert.equal(summary.moved.length, 3)
  const logFile = path.join(root, '归档', '.tidy-log.jsonl')
  const logLines = readFileSync(logFile, 'utf8').trim().split(/\r?\n/)
  assert.equal(logLines.length, 3)
  assert.equal(JSON.parse(logLines[0]).to === '归档/脚本/202612/new_script-2.sh', true)
  assert.equal(existsSync(path.join(root, '归档', '.tidy-last.json')), true)

  // 5. status lists the moves; undo restores them and marks the batch undone.
  const status = actionStatus(root, cfg, {})
  assert.match(status, /new_script-2\.sh/)
  assert.match(status, /归档\/巡检报告\/202612/)
  const undone = actionUndo(root, cfg, {})
  assert.match(undone, /恢复 3 个/)
  assert.equal(readFileSync(path.join(root, 'new_script.sh'), 'utf8'), 'content:new_script.sh')
  assert.equal(readFileSync(path.join(root, '专题报告.docx'), 'utf8'), 'content:专题报告.docx')
  assert.equal(existsSync(path.join(root, '监管锁安全巡检报告_20261227_0200.pdf')), true)
  assert.equal(existsSync(path.join(root, '归档', '脚本', '202612', 'new_script-2.sh')), false)
  assert.match(actionUndo(root, cfg, {}), /都已撤销|没有可撤销/)

  // 6. dry-run reports moves without touching the filesystem.
  writeFileSync(path.join(root, 'dryrun.sh'), 'dry')
  const dry = tidyRoot(root, ['dryrun.sh'], {}, normalizeConfig({ dryRun: true }), now)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.moved.length, 1)
  assert.equal(existsSync(path.join(root, 'dryrun.sh')), true)
  assert.equal(existsSync(path.join(root, '归档', '脚本', '202612', 'dryrun.sh')), false)

  // 7. New files appearing while a turn runs are detected by name difference.
  const before = new Set(readdirSync(root))
  writeFileSync(path.join(root, 'turn_new.sh'), 'x')
  const after = readdirSync(root).filter((n) => !before.has(n))
  assert.deepEqual(after, ['turn_new.sh'])

  assert.ok(DEFAULTS.rules.length >= 3)
  console.log(`selftest ok (${root})`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
