import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  addTeamMemory,
  bootstrapTeamMemory,
  buildMemoryDynamicContext,
  buildMemorySliceText,
  buildMemoryStaticSection,
  loadTeamMemory,
  readTeamMemory,
  redactSecrets,
  recordUserDecision,
  teamMemoryPath,
} from '../lib/team-memory.js'
import { createWorkflowState, recordGuardianReview, recordRoleCompletion } from '../lib/workflow-core.js'
import { saveWorkflowState } from '../lib/workflow-store.js'

const NOW = '2026-12-26T14:00:00.000Z'
const LATER = '2026-12-26T14:01:00.000Z'
const FAIL = { verdict: 'fail', issues: [{ section: '§5', severity: 'major', comment: 'missing test' }], summary: 'VERDICT_SENTINEL' }
const PASS = { verdict: 'pass', issues: [], summary: 'all acceptance criteria met' }

function makeWorkspace() {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-memory-test-'))
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({
    name: 'memory-fixture',
    devDependencies: { typescript: '^5.0.0' },
  }), 'utf8')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'TASK.md'), '# TASK.md\n## 1. 需求概述\nfix\n## 4. 任务拆分\n- P0 修复并补回归测试\n## 5. 验收标准\n1. pass\n', 'utf8')
  return workspace
}

function makeState(workspace) {
  return createWorkflowState({
    workflowId: 'tw-memory-test',
    mainSessionId: 'main-1',
    workspace,
    title: '记忆测试任务',
    request: '请验证记忆自动沉淀。',
    background: '该项目是用于验证记忆模块的 TypeScript 示例。',
    changeType: 'new-feature',
    confirmedSmallBug: false,
    localOnly: false,
    now: NOW,
  })
}

test('bootstrap records project background, detected stack, structure, consensus defaults and memory file', () => {
  const workspace = makeWorkspace()
  try {
    const state = makeState(workspace)
    bootstrapTeamMemory(workspace, state, NOW)
    saveWorkflowState(state)
    const memory = loadTeamMemory(workspace)
    const projectText = memory.project.map(entry => entry.text).join('\n')
    assert.match(projectText, /TypeScript/)
    assert.match(projectText, /src\//)
    assert.match(projectText, /package\.json/)
    assert.match(projectText, /记忆模块的 TypeScript 示例/)
    assert.deepEqual(new Set(memory.consensus.map(entry => entry.category)), new Set(['review', 'implementation', 'release', 'tokens']))
    assert.equal(memory.workflow.workflowId, 'tw-memory-test')
    assert.equal(memory.workflow.taskVersion.startsWith('sha256:'), true)
    assert.deepEqual(memory.workflow.todos, ['P0 修复并补回归测试'])
    assert.equal(memory.project.every(entry => entry.createdAt === NOW && entry.updatedAt === NOW), true)
    assert.equal(memory.consensus.every(entry => entry.createdAt === NOW), true)
    assert.ok(teamMemoryPath(workspace).endsWith(join('.dsh', 'team-workflow', 'memory.json')))
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(workspace + '-unused', { recursive: true, force: true })
  }
})

test('automatic triggers record plan pass, final pass, user decision and release completion', () => {
  const workspace = makeWorkspace()
  try {
    let state = makeState(workspace)
    bootstrapTeamMemory(workspace, state, NOW)
    saveWorkflowState(state)

    state = recordRoleCompletion(state, 'architect', 'completed', 'TASK.md ready', LATER)
    state = recordGuardianReview(state, PASS, LATER)
    saveWorkflowState(state)
    let memory = loadTeamMemory(workspace)
    assert.ok(memory.project.some(entry => entry.text.startsWith('方案通过：') && entry.source === 'trigger:plan-passed'))
    assert.equal(memory.workflow.phase, 'implementation')
    assert.equal(memory.workflow.lastReview.verdict, 'pass')

    state = recordRoleCompletion(state, 'coder', 'completed', 'implemented and tested', LATER)
    state = recordGuardianReview(state, PASS, LATER)
    saveWorkflowState(state)
    memory = loadTeamMemory(workspace)
    assert.ok(memory.project.some(entry => entry.text.startsWith('终审通过：') && entry.source === 'trigger:final-review-passed'))
    assert.equal(memory.workflow.phase, 'release')

    state = recordRoleCompletion(state, 'ops', 'completed', 'release checklist prepared', LATER)
    saveWorkflowState(state)
    memory = loadTeamMemory(workspace)
    assert.ok(memory.project.some(entry => entry.text.startsWith('发布流程完成：') && entry.source === 'trigger:release-completed'))
    assert.equal(memory.workflow.status, 'completed')

    recordUserDecision(workspace, {
      workflowId: state.workflowId,
      kind: 'ask',
      question: '方案 A 还是方案 B？',
      answer: '方案 B',
      at: LATER,
    })
    memory = loadTeamMemory(workspace)
    assert.ok(memory.project.some(entry => entry.text.includes('用户拍板：方案 A 还是方案 B？ → 方案 B') && entry.source === 'trigger:user-decision'))
    assert.equal(memory.workflow.lastDecision.answer, '方案 B')

    // Re-saving the same transition must not duplicate the automatic entries.
    const before = memory.project.length
    saveWorkflowState(state)
    assert.equal(loadTeamMemory(workspace).project.length, before)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('entries deduplicate, keep timestamps and compact at the per-layer cap', () => {
  const workspace = makeWorkspace()
  try {
    const first = addTeamMemory(workspace, 'project', { text: '  Repeated   fact  ', tags: ['one'], source: 'test' }, NOW)
    assert.equal(first.deduped, false)
    const second = addTeamMemory(workspace, 'project', { text: 'Repeated fact', tags: ['two'], source: 'test' }, LATER)
    assert.equal(second.deduped, true)
    assert.equal(second.entry.createdAt, NOW)
    assert.equal(second.entry.updatedAt, LATER)
    assert.equal(second.entry.seenCount, 2)
    assert.deepEqual(second.entry.tags.sort(), ['one', 'two'])
    let memory = loadTeamMemory(workspace)
    assert.equal(memory.project.filter(entry => entry.text === 'Repeated fact').length, 1)

    for (let i = 0; i < 70; i++) addTeamMemory(workspace, 'consensus', { text: `动态共识 ${i}`, category: 'general' }, LATER)
    memory = loadTeamMemory(workspace)
    assert.equal(memory.consensus.length, 64)
    assert.ok(memory.stats.pruned >= 10)
    assert.equal(memory.stats.lastCompactedAt, LATER)
    assert.equal(memory.consensus.some(entry => entry.text === '动态共识 0'), false, 'oldest entries are compacted away')
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('role slices contain exactly their allowed layers and the orchestrator slice restores project + workflow state', () => {
  const workspace = makeWorkspace()
  try {
    let state = makeState(workspace)
    saveWorkflowState(state)
    addTeamMemory(workspace, 'project', { text: 'PROJECT_SENTINEL', tags: ['project'] }, NOW)
    for (const [category, token] of [
      ['review', 'REVIEW_SENTINEL'],
      ['implementation', 'IMPL_SENTINEL'],
      ['release', 'RELEASE_SENTINEL'],
      ['tokens', 'TOKEN_SENTINEL'],
      ['general', 'GENERAL_SENTINEL'],
    ]) addTeamMemory(workspace, 'consensus', { text: token, category }, NOW)
    state = recordRoleCompletion(state, 'architect', 'completed', 'plan', LATER)
    state = recordGuardianReview(state, FAIL, LATER)
    saveWorkflowState(state)

    const architect = buildMemorySliceText(workspace, 'architect')
    assert.match(architect, /PROJECT_SENTINEL/)
    for (const token of ['REVIEW_SENTINEL', 'IMPL_SENTINEL', 'RELEASE_SENTINEL', 'TOKEN_SENTINEL', 'GENERAL_SENTINEL']) assert.match(architect, new RegExp(token))
    assert.doesNotMatch(architect, /VERDICT_SENTINEL/)

    const guardian = buildMemorySliceText(workspace, 'guardian')
    assert.match(guardian, /REVIEW_SENTINEL/)
    assert.match(guardian, /VERDICT_SENTINEL/)
    for (const token of ['PROJECT_SENTINEL', 'IMPL_SENTINEL', 'RELEASE_SENTINEL', 'TOKEN_SENTINEL', 'GENERAL_SENTINEL']) assert.doesNotMatch(guardian, new RegExp(token))

    const coder = buildMemorySliceText(workspace, 'coder')
    assert.match(coder, /IMPL_SENTINEL/)
    assert.match(coder, /TASK\.md/)
    assert.match(coder, /P0 修复并补回归测试/)
    for (const token of ['PROJECT_SENTINEL', 'REVIEW_SENTINEL', 'RELEASE_SENTINEL', 'TOKEN_SENTINEL', 'GENERAL_SENTINEL', 'VERDICT_SENTINEL']) assert.doesNotMatch(coder, new RegExp(token))

    const ops = buildMemorySliceText(workspace, 'ops')
    assert.match(ops, /RELEASE_SENTINEL/)
    assert.match(ops, /TOKEN_SENTINEL/)
    for (const token of ['PROJECT_SENTINEL', 'REVIEW_SENTINEL', 'IMPL_SENTINEL', 'GENERAL_SENTINEL', 'VERDICT_SENTINEL']) assert.doesNotMatch(ops, new RegExp(token))

    // A new session's first assembly reads the same workspace-level store.
    const orchestrator = buildMemorySliceText(workspace, 'orchestrator')
    assert.match(orchestrator, /团队记忆/)
    assert.match(orchestrator, /PROJECT_SENTINEL/)
    assert.match(orchestrator, /VERDICT_SENTINEL/)
    assert.match(orchestrator, /最近工作流状态/)
    assert.match(orchestrator, /tw-memory-test/)

    const filtered = readTeamMemory(workspace, 'consensus', 'IMPL_SENTINEL')
    assert.equal(filtered.consensus.length, 1)
    assert.equal(filtered.project, undefined)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('every Guardian round appends immutable TASK.md and review history files without overwriting earlier rounds', () => {
  const workspace = makeWorkspace()
  try {
    let state = makeState(workspace)
    bootstrapTeamMemory(workspace, state, NOW)
    saveWorkflowState(state)
    state = recordRoleCompletion(state, 'architect', 'completed', 'plan', LATER)
    state = recordGuardianReview(state, PASS, LATER)
    saveWorkflowState(state)
    const dir = join(workspace, '.dsh', 'team-workflow', 'history', 'tw-memory-test')
    assert.deepEqual(readdirSync(dir).sort(), ['TASK-0001-plan-r1.md', 'review-0001-plan-r1.json'])
    const firstTask = readFileSync(join(dir, 'TASK-0001-plan-r1.md'), 'utf8')
    assert.match(firstTask, /# TASK\.md/)
    const firstReview = JSON.parse(readFileSync(join(dir, 'review-0001-plan-r1.json'), 'utf8'))
    assert.equal(firstReview.verdict, 'pass')
    assert.equal(firstReview.phase, 'plan')
    assert.equal(firstReview.round, 1)

    writeFileSync(join(workspace, 'TASK.md'), `${firstTask}\nRevision 2 appended for implementation.\n`, 'utf8')
    state = recordRoleCompletion(state, 'coder', 'completed', 'implemented', LATER)
    state = recordGuardianReview(state, FAIL, LATER)
    saveWorkflowState(state)
    assert.deepEqual(readdirSync(dir).sort(), [
      'TASK-0001-plan-r1.md',
      'TASK-0002-implementation-r1.md',
      'review-0001-plan-r1.json',
      'review-0002-implementation-r1.json',
    ])
    assert.equal(readFileSync(join(dir, 'TASK-0001-plan-r1.md'), 'utf8'), firstTask, 'round 1 TASK.md snapshot stays unchanged')
    assert.match(readFileSync(join(dir, 'TASK-0002-implementation-r1.md'), 'utf8'), /Revision 2 appended/)
    const secondReview = JSON.parse(readFileSync(join(dir, 'review-0002-implementation-r1.json'), 'utf8'))
    assert.equal(secondReview.verdict, 'fail')
    assert.equal(secondReview.phase, 'implementation')
    assert.equal(secondReview.issues[0].comment, 'missing test')
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('fast path completion records fast-fix-completed, never release-completed, and uses the fast brief version', () => {
  const workspace = makeWorkspace()
  try {
    let state = createWorkflowState({
      workflowId: 'tw-fast-memory-test',
      mainSessionId: 'main-fast',
      workspace,
      title: '快路径自测',
      request: '只创建一个本地冒烟文件。',
      background: '确认的本地小修复。',
      changeType: 'small-bug',
      confirmedSmallBug: true,
      localOnly: true,
      now: NOW,
    })
    assert.equal(state.mode, 'fast')
    bootstrapTeamMemory(workspace, state, NOW)
    saveWorkflowState(state)
    state = recordRoleCompletion(state, 'coder', 'completed', 'smoke file created', LATER)
    assert.equal(state.status, 'completed')
    saveWorkflowState(state)
    const memory = loadTeamMemory(workspace)
    const project = memory.project.map(entry => ({ text: entry.text, source: entry.source }))
    assert.ok(project.some(entry => entry.source === 'trigger:fast-fix-completed'))
    assert.ok(project.some(entry => entry.text.includes('快路径完成')))
    assert.equal(project.some(entry => entry.source === 'trigger:release-completed'), false)
    assert.equal(project.some(entry => entry.text.includes('发布流程完成')), false)
    assert.equal(memory.workflow.mode, 'fast')
    assert.equal(memory.workflow.baselineTaskVersion, null)
    assert.equal(memory.workflow.taskVersion.startsWith('sha256:'), true)
    const firstVersion = memory.workflow.taskVersion
    saveWorkflowState({ ...state, updatedAt: LATER })
    assert.equal(loadTeamMemory(workspace).workflow.taskVersion, firstVersion)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('tech stack detection also summarizes immediate subprojects with manifests', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-memory-test-'))
  try {
    writeFileSync(join(workspace, 'README.md'), '# root', 'utf8')
    mkdirSync(join(workspace, 'plugin-sub'), { recursive: true })
    writeFileSync(join(workspace, 'plugin-sub', 'package.json'), JSON.stringify({
      name: 'plugin-sub',
      devDependencies: { typescript: '^5.0.0' },
    }), 'utf8')
    writeFileSync(join(workspace, 'plugin-sub', 'tsconfig.json'), '{}', 'utf8')
    writeFileSync(join(workspace, 'plugin-sub', 'pnpm-lock.yaml'), '', 'utf8')
    const state = makeState(workspace)
    bootstrapTeamMemory(workspace, state, NOW)
    const memory = loadTeamMemory(workspace)
    const stack = memory.project.find(entry => entry.text.startsWith('技术栈：'))?.text ?? ''
    assert.match(stack, /plugin-sub: Node\.js/)
    assert.match(stack, /TypeScript/)
    assert.match(stack, /pnpm/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('common credential shapes are redacted before memory persistence', () => {
  const workspace = makeWorkspace()
  try {
    addTeamMemory(workspace, 'project', {
      text: 'github ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 and api sk-1234567890abcdefghij and password=supersecretvalue',
      source: 'test',
    }, NOW)
    const memory = loadTeamMemory(workspace)
    const text = memory.project.map(entry => entry.text).join('\n')
    assert.equal(text.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'), false)
    assert.equal(text.includes('sk-1234567890abcdefghij'), false)
    assert.equal(text.includes('supersecretvalue'), false)
    assert.match(text, /\[REDACTED/)
    assert.equal(redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345').includes('abcdefghijklmnopqrstuvwxyz012345'), false)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('memory slices stay bounded and keep the newest project entries within the per-group budget', () => {
  const workspace = makeWorkspace()
  try {
    for (let index = 0; index < 30; index++) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
      addTeamMemory(workspace, 'project', { text: `BUDGET_ENTRY_${String(index).padStart(2, '0')}` }, at)
    }
    const orchestrator = buildMemorySliceText(workspace, 'orchestrator')
    assert.match(orchestrator, /BUDGET_ENTRY_29/)
    assert.match(orchestrator, /BUDGET_ENTRY_06/)
    assert.doesNotMatch(orchestrator, /BUDGET_ENTRY_00/)
    assert.doesNotMatch(orchestrator, /BUDGET_ENTRY_05/)
    assert.match(orchestrator, /另有 6 条记忆已省略/)
    const architect = buildMemorySliceText(workspace, 'architect')
    assert.match(architect, /BUDGET_ENTRY_29/)
    assert.doesNotMatch(architect, /BUDGET_ENTRY_00/)
    assert.match(architect, /另有 6 条记忆已省略/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('memory slice ranking keeps an older entry relevant to the active workflow ahead of newer unrelated entries', () => {
  const workspace = makeWorkspace()
  try {
    const state = createWorkflowState({
      workflowId: 'tw-relevance-test',
      mainSessionId: 'main-relevance',
      workspace,
      title: 'POW_UNIQUE 优化',
      request: '修复 POW_UNIQUE 相关问题。',
      background: '相关性排序测试。',
      changeType: 'new-feature',
      confirmedSmallBug: false,
      localOnly: false,
      now: NOW,
    })
    saveWorkflowState(state)
    addTeamMemory(workspace, 'project', { text: 'RELEVANT_OLD_FACT POW_UNIQUE' }, '2026-01-01T00:00:00.000Z')
    for (let index = 0; index < 30; index++) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, 1 + index)).toISOString()
      addTeamMemory(workspace, 'project', { text: `UNRELATED_${String(index).padStart(2, '0')}` }, at)
    }
    const slice = buildMemorySliceText(workspace, 'orchestrator')
    assert.match(slice, /RELEVANT_OLD_FACT/)
    assert.match(slice, /UNRELATED_29/)
    assert.doesNotMatch(slice, /UNRELATED_00/)
    assert.match(slice, /另有 7 条记忆已省略/)
    const architect = buildMemorySliceText(workspace, 'architect')
    assert.match(architect, /RELEVANT_OLD_FACT/)
    assert.doesNotMatch(architect, /UNRELATED_00/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('memory slices inject compact previews instead of full long entries', () => {
  const workspace = makeWorkspace()
  try {
    const longText = `LONG_ENTRY_${'Z'.repeat(900)}_TAIL_SENTINEL`
    addTeamMemory(workspace, 'project', { text: longText }, NOW)
    const slice = buildMemorySliceText(workspace, 'orchestrator')
    assert.match(slice, /LONG_ENTRY_ZZZ/)
    assert.match(slice, /…/)
    assert.match(slice, /\{preview; full:[0-9a-f]+\}/)
    assert.doesNotMatch(slice, /_TAIL_SENTINEL/)
    assert.ok(slice.length < 1200, 'one previewed long entry must stay small')
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('static memory sections hold stable consensus while dynamic contexts hold project and workflow state', () => {
  const workspace = makeWorkspace()
  try {
    let state = makeState(workspace)
    saveWorkflowState(state)
    addTeamMemory(workspace, 'project', { text: 'PROJECT_SENTINEL', tags: ['project'] }, NOW)
    for (const [category, token] of [
      ['review', 'REVIEW_SENTINEL'],
      ['implementation', 'IMPL_SENTINEL'],
      ['release', 'RELEASE_SENTINEL'],
      ['tokens', 'TOKEN_SENTINEL'],
    ]) addTeamMemory(workspace, 'consensus', { text: token, category }, NOW)
    state = recordRoleCompletion(state, 'architect', 'completed', 'plan', LATER)
    state = recordGuardianReview(state, FAIL, LATER)
    saveWorkflowState(state)

    const architectStatic = buildMemoryStaticSection(workspace, 'architect')
    const architectDynamic = buildMemoryDynamicContext(workspace, 'architect')
    for (const token of ['REVIEW_SENTINEL', 'IMPL_SENTINEL', 'RELEASE_SENTINEL', 'TOKEN_SENTINEL']) assert.match(architectStatic, new RegExp(token))
    assert.doesNotMatch(architectStatic, /PROJECT_SENTINEL/)
    assert.match(architectDynamic, /PROJECT_SENTINEL/)
    assert.doesNotMatch(architectDynamic, /REVIEW_SENTINEL|IMPL_SENTINEL|RELEASE_SENTINEL|TOKEN_SENTINEL/)

    const guardianStatic = buildMemoryStaticSection(workspace, 'guardian')
    const guardianDynamic = buildMemoryDynamicContext(workspace, 'guardian')
    assert.match(guardianStatic, /REVIEW_SENTINEL/)
    assert.doesNotMatch(guardianStatic, /PROJECT_SENTINEL|IMPL_SENTINEL|RELEASE_SENTINEL|TOKEN_SENTINEL|VERDICT_SENTINEL/)
    assert.match(guardianDynamic, /VERDICT_SENTINEL/)
    assert.doesNotMatch(guardianDynamic, /PROJECT_SENTINEL|REVIEW_SENTINEL|IMPL_SENTINEL|RELEASE_SENTINEL|TOKEN_SENTINEL/)

    const coderStatic = buildMemoryStaticSection(workspace, 'coder')
    const coderDynamic = buildMemoryDynamicContext(workspace, 'coder')
    assert.match(coderStatic, /IMPL_SENTINEL/)
    assert.doesNotMatch(coderStatic, /PROJECT_SENTINEL|REVIEW_SENTINEL|RELEASE_SENTINEL|TOKEN_SENTINEL/)
    assert.match(coderDynamic, /TASK\.md/)
    assert.match(coderDynamic, /P0 修复并补回归测试/)
    assert.doesNotMatch(coderDynamic, /PROJECT_SENTINEL|REVIEW_SENTINEL|VERDICT_SENTINEL/)

    const opsStatic = buildMemoryStaticSection(workspace, 'ops')
    assert.match(opsStatic, /RELEASE_SENTINEL/)
    assert.match(opsStatic, /TOKEN_SENTINEL/)
    assert.equal(buildMemoryDynamicContext(workspace, 'ops'), '')
    assert.equal(buildMemoryStaticSection(workspace, 'orchestrator'), '')
    const orchestratorDynamic = buildMemoryDynamicContext(workspace, 'orchestrator')
    assert.match(orchestratorDynamic, /PROJECT_SENTINEL/)
    assert.match(orchestratorDynamic, /最近工作流状态/)
    assert.match(orchestratorDynamic, /VERDICT_SENTINEL/)
    assert.doesNotMatch(orchestratorDynamic, /REVIEW_SENTINEL|IMPL_SENTINEL/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('long memory previews center on the first relevant workflow query token', () => {
  const workspace = makeWorkspace()
  try {
    const state = {
      ...makeState(workspace),
      title: 'REMOTE_TOKEN 专项',
      request: '处理 REMOTE_TOKEN。',
    }
    saveWorkflowState(state)
    addTeamMemory(workspace, 'project', { text: `${'A'.repeat(400)} REMOTE_TOKEN ${'B'.repeat(400)}` }, NOW)
    const slice = buildMemorySliceText(workspace, 'orchestrator')
    assert.match(slice, /…AAAA/)
    assert.match(slice, /REMOTE_TOKEN/)
    assert.match(slice, /\{preview; full:[0-9a-f]+\}/)
    assert.match(slice, /BBBB…/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
