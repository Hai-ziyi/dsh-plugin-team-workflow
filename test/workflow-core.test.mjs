import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  MAX_ROUNDS_PER_PHASE,
  TeamWorkflowError,
  actionTargetName,
  assertHandoffAllowed,
  buildDelegationAction,
  composeHandoffPrompt,
  createWorkflowState,
  decideTriage,
  escalateWorkflow,
  extractGuardianReview,
  findRoleChild,
  normalizeGuardianReview,
  recordChildStart,
  recordGuardianReview,
  recordRoleCompletion,
  summarizeWorkflow,
} from '../lib/workflow-core.js'
import { loadWorkflowState, saveWorkflowState, workflowStatePath } from '../lib/workflow-store.js'

const NOW = '2026-12-26T13:30:00.000Z'
const LATER = '2026-12-26T13:31:00.000Z'
const FAIL = {
  verdict: 'fail',
  issues: [{ section: '## 5. 验收标准', severity: 'major', comment: '第 2 条缺少回归测试。' }],
  summary: '需要补充验收证据。',
}
const PASS = { verdict: 'pass', issues: [], summary: '验收标准已满足。' }

function state(changeType = 'new-feature') {
  return createWorkflowState({
    workflowId: 'tw-test',
    mainSessionId: 'session-main',
    workspace: 'C:/team-workflow-test',
    title: '测试任务',
    request: '请实现并审查这个需求。',
    background: '项目约定：修改前先读 TASK.md。',
    changeType,
    confirmedSmallBug: false,
    localOnly: false,
    now: NOW,
  })
}

test('triage only chooses fast path for a confirmed, local small bug', () => {
  assert.deepEqual(
    [decideTriage({ changeType: 'small-bug', confirmedSmallBug: true, localOnly: true }).mode,
      decideTriage({ changeType: 'small-bug', confirmedSmallBug: false, localOnly: true }).mode,
      decideTriage({ changeType: 'small-bug', confirmedSmallBug: true, localOnly: false }).mode,
      decideTriage({ changeType: 'new-feature', confirmedSmallBug: true, localOnly: true }).mode,
      decideTriage({ changeType: 'uncertain', confirmedSmallBug: true, localOnly: true }).mode,
      decideTriage({ changeType: 'external-impact', confirmedSmallBug: true, localOnly: true }).mode],
    ['fast', 'slow', 'slow', 'slow', 'slow', 'slow'],
  )
  assert.match(decideTriage({ changeType: 'new-feature', confirmedSmallBug: false, localOnly: false }).reason, /慢路径/)
  assert.throws(() => decideTriage({ changeType: 'unknown', confirmedSmallBug: true, localOnly: true }), TeamWorkflowError)
})

test('initial state is triage-driven: slow starts at architect and fast starts at coder', () => {
  const slow = state()
  assert.equal(slow.mode, 'slow')
  assert.equal(slow.phase, 'plan')
  assert.equal(slow.round, 1)
  assert.equal(slow.nextRole, 'architect')
  assert.equal(slow.status, 'active')
  assert.equal(slow.maxRoundsPerPhase, MAX_ROUNDS_PER_PHASE)

  const fast = createWorkflowState({
    workflowId: 'tw-fast',
    mainSessionId: 'session-main',
    workspace: 'C:/team-workflow-test',
    title: '修复空指针',
    request: '修复 foo() 在 null 上的崩溃。',
    changeType: 'small-bug',
    confirmedSmallBug: true,
    localOnly: true,
    now: NOW,
  })
  assert.equal(fast.mode, 'fast')
  assert.equal(fast.phase, 'fast-fix')
  assert.equal(fast.nextRole, 'coder')
  assert.equal(fast.reviews.length, 0)
})

test('Guardian fail returns to the upstream phase owner and stops after round 3', () => {
  let s = state()
  s = recordRoleCompletion(s, 'architect', 'completed', '已写入 TASK.md v1', LATER)
  assert.equal(s.nextRole, 'guardian')
  assert.equal(s.round, 1)

  s = recordGuardianReview(s, FAIL, LATER)
  assert.equal(s.phase, 'plan')
  assert.equal(s.round, 2)
  assert.equal(s.nextRole, 'architect')
  assert.equal(s.lastReview.verdict, 'fail')
  assert.equal(s.reviews.length, 1)

  assert.throws(() => assertHandoffAllowed(s, 'coder'), /Gate blocked coder/)
  assert.throws(() => assertHandoffAllowed(s, 'guardian'), /Gate blocked guardian/)
  assertHandoffAllowed(s, 'architect')

  s = recordRoleCompletion(s, 'architect', 'completed', '已修复 issues', LATER)
  s = recordGuardianReview(s, FAIL, LATER)
  assert.equal(s.round, 3)
  assert.equal(s.nextRole, 'architect')

  s = recordRoleCompletion(s, 'architect', 'completed', '已修复 issues（第 3 轮）', LATER)
  const beforeCap = s
  s = recordGuardianReview(s, FAIL, LATER)
  assert.equal(s.status, 'escalated')
  assert.equal(s.phase, 'escalated')
  assert.equal(s.nextRole, null)
  assert.equal(s.reviews.length, 3)
  assert.equal(s.escalation.reason, 'max_rounds')
  assert.match(s.escalation.message, /3 轮/)
  assert.throws(() => assertHandoffAllowed(s, 'architect'), /gate is closed/)
  assert.throws(() => recordGuardianReview(s, PASS, LATER), /no Guardian review is accepted/)
  assert.equal(beforeCap.status, 'active', 'state transitions do not mutate the input state')
})

test('Guardian pass advances plan → implementation → release → completed, with a second loop', () => {
  let s = state()
  s = recordRoleCompletion(s, 'architect', 'completed', 'TASK.md done', LATER)
  s = recordGuardianReview(s, PASS, LATER)
  assert.equal(s.phase, 'implementation')
  assert.equal(s.round, 1)
  assert.equal(s.nextRole, 'coder')

  s = recordRoleCompletion(s, 'coder', 'completed', 'implementation', LATER)
  assert.equal(s.phase, 'implementation')
  assert.equal(s.nextRole, 'guardian')
  s = recordGuardianReview(s, FAIL, LATER)
  assert.equal(s.phase, 'implementation')
  assert.equal(s.round, 2)
  assert.equal(s.nextRole, 'coder')

  s = recordRoleCompletion(s, 'coder', 'completed', 'fix review', LATER)
  assert.equal(s.nextRole, 'guardian')
  s = recordGuardianReview(s, PASS, LATER)
  assert.equal(s.phase, 'release')
  assert.equal(s.round, 1)
  assert.equal(s.nextRole, 'ops')

  s = recordRoleCompletion(s, 'ops', 'completed', 'release checklist ready', LATER)
  assert.equal(s.status, 'completed')
  assert.equal(s.phase, 'done')
  assert.equal(s.nextRole, null)
  assert.equal(s.lastReview.verdict, 'pass')
  assert.throws(() => assertHandoffAllowed(s, 'ops'), /gate is closed/)

  const summary = summarizeWorkflow(s)
  assert.equal(summary.status, 'completed')
  assert.equal(summary.lastReview.verdict, 'pass')
})

test('fast path completes after Coder and never exposes architect or guardian', () => {
  let s = createWorkflowState({
    workflowId: 'tw-fast',
    mainSessionId: 'session-main',
    workspace: 'C:/team-workflow-test',
    title: '修复 off-by-one',
    request: '仅修复 index 范围的 off-by-one 并补回归测试。',
    changeType: 'small-bug',
    confirmedSmallBug: true,
    localOnly: true,
    now: NOW,
  })
  assert.equal(s.nextRole, 'coder')
  assert.throws(() => assertHandoffAllowed(s, 'architect'), /Gate blocked architect/)
  assert.throws(() => assertHandoffAllowed(s, 'guardian'), /Gate blocked guardian/)
  assertHandoffAllowed(s, 'coder')
  s = recordRoleCompletion(s, 'coder', 'completed', 'fixed + test passed', LATER)
  assert.equal(s.status, 'completed')
  assert.equal(s.nextRole, null)
  assert.equal(s.reviews.length, 0)
  assert.equal(s.lastReview, null)
  assert.throws(() => assertHandoffAllowed(s, 'guardian'), /gate is closed/)
})

test('a failed role run or an explicit escalation stops progress without inventing a verdict', () => {
  let s = state()
  s = recordRoleCompletion(s, 'architect', 'error', 'upstream failed', LATER)
  assert.equal(s.status, 'active')
  assert.equal(s.nextRole, 'architect')
  assert.match(s.lastError, /stopReason=error/)
  const escaped = escalateWorkflow(s, 'needs_user', '需求范围存在歧义，请用户选择。', LATER)
  assert.equal(escaped.status, 'escalated')
  assert.equal(escaped.phase, 'escalated')
  assert.equal(escaped.nextRole, null)
  assert.equal(escaped.escalation.reason, 'needs_user')
  assert.equal(escaped.escalation.round, 1)
  assert.throws(() => escalateWorkflow(escaped, 'other', 'again', LATER), /already escalated/)
})

test('Guardian review parser accepts plain, fenced or prefaced JSON and rejects invalid fail verdicts', () => {
  assert.deepEqual(normalizeGuardianReview(FAIL), {
    verdict: 'fail',
    issues: [{ section: '## 5. 验收标准', severity: 'major', comment: '第 2 条缺少回归测试。' }],
    summary: '需要补充验收证据。',
  })
  assert.deepEqual(extractGuardianReview(JSON.stringify(PASS)), PASS)
  assert.deepEqual(extractGuardianReview('审查完毕：\n```json\n' + JSON.stringify(FAIL, null, 2) + '\n```'), normalizeGuardianReview(FAIL))
  const oddComment = { ...FAIL, issues: [{ ...FAIL.issues[0], comment: '花括号 } 和 "引号" 可以出现在字符串里。' }] }
  assert.equal(extractGuardianReview(`前言 ${JSON.stringify(oddComment)} 结语`).issues[0].comment, oddComment.issues[0].comment)
  assert.throws(() => extractGuardianReview('verdict: pass 但这不是 JSON'), /did not contain a valid structured verdict/)
  assert.throws(() => normalizeGuardianReview({ verdict: 'fail', issues: [], summary: 'x' }), /at least one issue/)
  assert.throws(() => normalizeGuardianReview({ verdict: 'pass', issues: [], summary: '' }), /non-empty summary/)
  assert.throws(() => normalizeGuardianReview({ verdict: 'maybe', issues: [], summary: 'x' }), /pass/)
})

test('handoff prompt includes full/delta TASK.md, previous verdict and background; fresh roles get pinned names', () => {
  let s = state()
  const first = composeHandoffPrompt(s, 'architect', { taskMd: null, taskMode: 'full', extraBackground: '这是一个本地演示。' })
  assert.match(first, /role: architect/)
  assert.match(first, /round: 1\/3/)
  assert.match(first, /TASK\.md 尚不存在/)
  assert.match(first, /项目约定：修改前先读 TASK\.md。/)
  assert.match(first, /这是一个本地演示。/)
  assert.match(first, /## 上一步 Guardian 的结构化结论\n（尚无 Guardian 结论）/)
  assert.doesNotMatch(first, /verdict":"fail/)

  const action = buildDelegationAction(s, 'architect', first)
  assert.equal(action.tool, 'architect')
  assert.equal(action.arguments.name, 'team-architect')
  assert.equal(actionTargetName(action), 'team-architect')
  assert.equal(action.arguments.prompt, first)

  s = recordRoleCompletion(s, 'architect', 'completed', 'first TASK.md', LATER)
  s = recordGuardianReview(s, FAIL, LATER)
  const revision = composeHandoffPrompt(s, 'architect', {
    taskMd: '# TASK.md\n## 1. 需求概述\ncurrent full text\n',
    taskMode: 'delta',
    taskDelta: '只修改验收标准第 2 条，补充回归测试要求。',
  })
  assert.match(revision, /task_mode: delta/)
  assert.match(revision, /TASK\.md 本轮增量/)
  assert.match(revision, /只修改验收标准第 2 条/)
  assert.doesNotMatch(revision, /current full text/)
  assert.match(revision, /"verdict": "fail"/)
  assert.match(revision, /第 2 条缺少回归测试/)

  const fullWithFence = composeHandoffPrompt(s, 'architect', {
    taskMd: '# TASK.md\n## 1. 需求概述\nfull plan',
    taskMode: 'full',
  })
  assert.match(fullWithFence, /--- BEGIN TASK\.md ---/)
  assert.match(fullWithFence, /full plan/)
  assert.match(fullWithFence, /"verdict": "fail"/)
  assert.throws(() => composeHandoffPrompt(state(), 'coder', { taskMd: null, taskMode: 'full' }), /Gate blocked coder/)
})

test('children are recorded once; later rounds choose send_message to the same child', () => {
  let s = state()
  s = recordRoleCompletion(s, 'architect', 'completed', 'TASK.md ready', LATER)
  const first = recordChildStart(s, { role: 'guardian', sessionId: 'session-guardian', name: 'team-guardian', at: LATER })
  const duplicate = recordChildStart(first, { role: 'guardian', sessionId: 'session-guardian-duplicate', name: 'team-guardian-2', at: LATER })
  assert.equal(duplicate.duplicateSpawns.length, 1)
  assert.match(duplicate.lastError, /spawned again/)
  assert.equal(findRoleChild(duplicate, 'guardian').sessionId, 'session-guardian')
  const action = buildDelegationAction(duplicate, 'guardian', 'prompt')
  assert.deepEqual(action, { tool: 'send_message', arguments: { agent: 'team-guardian', message: 'prompt' } })
  assert.equal(actionTargetName(action), 'team-guardian')
})

test('state store round-trips a workflow per main session in a temp workspace', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-core-test-'))
  try {
    const original = { ...state(), workspace }
    const path = saveWorkflowState(original)
    assert.equal(path, workflowStatePath(workspace, original.mainSessionId))
    assert.ok(readFileSync(path, 'utf8').includes('"version": 1'))
    const loaded = loadWorkflowState(workspace, original.mainSessionId)
    assert.deepEqual(loaded, original)
    assert.equal(loadWorkflowState(workspace, 'another-session'), undefined)
    const safe = workflowStatePath(workspace, '../unsafe/session:id')
    assert.ok(safe.endsWith('.json'))
    assert.ok(!safe.includes('..'))
    assert.ok(!safe.split(/[\\/]/).at(-1).includes(':'))
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
