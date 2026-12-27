/**
 * Live Phase 3 verification in an isolated base-only DSH profile.
 *
 * Covers:
 *   - automatic project/consensus/workflow memory sediment from real gate transitions;
 *   - role-specific memory slices in real child prompt assemblies;
 *   - a new main Session reading project memory + the latest workflow state from
 *     its first system-prompt assembly (no tool call needed for that probe);
 *   - the real tools/pre-execute hook denying git push / npm publish before the
 *     tool body, then a fake approval answerer granting one exact command via
 *     approval.request, one-shot consumption, and rejection escalation;
 *   - team_ask_user through the real userQuestions.ask seam and its user-decision memory.
 *
 * Requires a temp base-only profile with the bundle installed; uses the same
 * verification overlays as Phase 2. No LLM conversation is required.
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const profileName = process.argv[2]
if (typeof profileName !== 'string' || profileName.trim() === '') throw new Error('usage: verify-phase3.mjs <temporary-profile>')
assert.notEqual(profileName.toLowerCase(), 'desktop', 'refusing to run live verification in the desktop profile')
const installDir = process.env.DSH_INSTALL_DIR
assert.ok(installDir, 'DSH_INSTALL_DIR is unavailable')

const trace = process.env.TEAM_WF_VERIFY_DEBUG === '1' ? text => writeSync(2, `[verify-phase3] ${text}\n`) : () => {}
const out = text => writeSync(1, `${text}\n`)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    await wait(30)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const TASK_MD = [
  '# TASK.md — 阶段 3 记忆验证',
  '',
  '## 1. 需求概述',
  '验证三层团队记忆、自动沉淀和角色切片注入。',
  '## 2. 技术选型',
  '复用阶段 2 的 gate 与本地持久化。',
  '## 3. 模块设计',
  '新增 team-memory 模块与 HITL 审批。',
  '## 4. 任务拆分',
  '- P0 验证记忆跨会话恢复。',
  '- P0 验证发布前获得批准。',
  '## 5. 验收标准',
  '1. 新会话看到项目记忆和工作流状态。',
  '2. 未批准的发布命令不执行。',
].join('\n')

const PASS = { verdict: 'pass', issues: [], summary: 'PASS_SUMMARY_SENTINEL' }
const SENTINELS = {
  project: 'PROJECT_SENTINEL_P3',
  review: 'REVIEW_SENTINEL_P3',
  implementation: 'IMPL_SENTINEL_P3',
  release: 'RELEASE_SENTINEL_P3',
  tokens: 'TOKEN_SENTINEL_P3',
  general: 'GENERAL_SENTINEL_P3',
}

let booted
let fixture
const handles = []
let ctx
let scopeOf
let callSeq = 0
const starts = []
const ends = []
const approvalOutcomes = []
const approvalRequests = []
const questionRequests = []
const userAnswers = [{ answers: [{ id: 'decision', selected: ['方案 A'] }] }]
const fakeShellCalls = []
let fakeShellDisposer
const summary = { ok: false, phase: 3, profile: profileName, checks: {}, roleSlices: {}, hitl: {} }

try {
  const { runProfile } = await import(pathToFileURL(join(installDir, 'lib', 'profile-boot.js')).href)
  const { loadLayeredEnv } = await import(pathToFileURL(join(installDir, '..', 'dsh-app-boot', 'lib', 'index.js')).href)
  scopeOf = (await import(pathToFileURL(join(installDir, '..', 'dsh-scope', 'lib', 'index.js')).href)).scopeOf
  trace(`booting ${profileName}`)
  booted = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: profileName,
    patchFiles: [
      join(packageRoot, 'test/fixtures/base-host-tools-overlay.yml'),
      join(packageRoot, 'test/fixtures/phase2-control-overlay.yml'),
    ],
    args: [],
  })
  ctx = booted.ctx

  fixture = mkdtempSync(join(tmpdir(), 'team-workflow-phase3-live-'))
  const workspace = fixture
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'phase3-fixture', devDependencies: { typescript: '^5.0.0' } }, null, 2))
  writeFileSync(join(workspace, 'TASK.md'), '# STALE_TASK_SENTINEL\nprevious workflow task\n', 'utf8')

  ctx.on('subagent/start', info => {
    const snapshot = { id: info.id, parentSessionId: info.parentSessionId, role: undefined, model: undefined, assembly: undefined }
    try {
      const child = ctx.agents.get(info.id)
      snapshot.role = ctx.agentPresets.composedPreset(child.ctx)
      snapshot.model = child.model.current()
      const scope = scopeOf(child.ctx)
      snapshot.assembly = ctx.systemPrompt.assemble({ session: child.session, scope }).then(assembly => {
        const staticText = assembly.sections.find(section => section.name === 'team-workflow:memory-slice')?.text ?? ''
        const context = assembly.contexts.find(item => item.name === 'team-workflow:memory-context')
        const dynamicText = context?.text ?? ''
        return {
          persona: assembly.sections.find(section => section.name === 'deployment:persona-prefix')?.text ?? '',
          memorySlice: `${staticText}\n${dynamicText}`.trim(),
          memoryStatic: staticText,
          memoryContext: dynamicText,
          memoryOrder: assembly.sections.find(section => section.name === 'team-workflow:memory-slice')?.order,
          memoryContextOrder: context?.order,
        }
      })
    } catch (error) {
      snapshot.error = error instanceof Error ? error.message : String(error)
    }
    starts.push(snapshot)
  })
  ctx.on('subagent/end', info => { ends.push(info) })
  ctx.on('approval/request', async request => {
    approvalRequests.push(request)
    return approvalOutcomes.shift() ?? 'unavailable'
  })
  ctx.on('user-questions/request', async request => {
    questionRequests.push(request)
    return userAnswers.shift()
  })

  const callRaw = async (name, args, agent) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `verify-p3-${++callSeq}-${randomUUID()}`, name, arguments: JSON.stringify(args) }],
      agent,
      signal: AbortSignal.timeout(30_000),
    })
    const result = batch.results[0]?.result
    if (result === undefined) throw new Error(`tool ${name} returned no result`)
    return {
      isError: result.isError,
      value: result.value,
      message: result.isError ? result.error.message : '',
      content: (result.content ?? []).map(block => block.type === 'text' ? block.text : '').join(''),
    }
  }
  const call = async (name, args, agent) => {
    const result = await callRaw(name, args, agent)
    if (result.isError) throw new Error(`tool ${name} failed: ${result.message}`)
    return result.value
  }
  const waitStatus = async (main, predicate, label, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs
    let last
    while (Date.now() < deadline) {
      last = await call('team_status', {}, main)
      if (predicate(last)) return last
      await wait(30)
    }
    throw new Error(`Timed out waiting for status ${label}; last=${JSON.stringify(last)?.slice(0, 1200)}`)
  }
  const emitCompleted = (main, childId, text) => ctx.emit('subagent/end', {
    parentSessionId: main.id,
    id: childId,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text }],
  })
  const createMain = async () => {
    const handle = await ctx.agents.create({
      sessionId: `session-team-workflow-p3-${randomUUID()}`,
      meta: { cwd: workspace },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    handles.push(handle)
    return handle.agent
  }
  const spawnAction = async (main, action, label) => {
    const startCount = starts.length
    const endCount = ends.length
    const result = await callRaw(action.tool, action.arguments, main)
    assert.equal(result.isError, false, `${label}: ${result.message}`)
    const started = await waitFor(() => starts.slice(startCount).find(item => item.parentSessionId === main.id && item.role === action.tool), `${label}: start`)
    await wait(250)
    if (ctx.agents.get(started.id) !== undefined) ctx.subagents.interrupt(started.id, { kind: 'ancestor', agent: main })
    const ended = await waitFor(() => ends.slice(endCount).find(item => item.id === started.id), `${label}: end`)
    assert.equal(ended.stopReason, 'aborted', `${label}: expected aborted test child`)
    return { started, assembly: await started.assembly }
  }
  // -------------------------------------------------------------------------
  // Main 1: memory sediment from real gate transitions and role slice checks.
  // -------------------------------------------------------------------------
  trace('creating main1')
  const main1 = await createMain()
  const begin1 = await call('team_begin', {
    title: '阶段 3 记忆工作流',
    request: '验证团队记忆自动沉淀与角色切片。',
    change_type: 'new-feature',
    background: '项目背景：使用 TypeScript 的 DSH 插件。',
  }, main1)
  assert.equal(begin1.mode, 'slow')
  writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
  for (const entry of [
    { layer: 'project', text: SENTINELS.project },
    { layer: 'consensus', text: SENTINELS.review, category: 'review' },
    { layer: 'consensus', text: SENTINELS.implementation, category: 'implementation' },
    { layer: 'consensus', text: SENTINELS.release, category: 'release' },
    { layer: 'consensus', text: SENTINELS.tokens, category: 'tokens' },
    { layer: 'consensus', text: SENTINELS.general, category: 'general' },
  ]) await call('team_add_memory', entry, main1)
  const bootstrapped = await call('team_read_memory', { layer: 'all' }, main1)
  assert.ok(bootstrapped.project.some(entry => entry.text.includes('TypeScript')))
  assert.ok(bootstrapped.project.some(entry => entry.text.includes('src/')))
  assert.ok(bootstrapped.project.some(entry => entry.text.includes('项目背景：使用 TypeScript')))
  assert.equal(new Set(bootstrapped.consensus.map(entry => entry.category)).size >= 4, true)
  assert.ok(existsSync(join(workspace, '.dsh', 'team-workflow', 'memory.json')))
  summary.checks.bootstrap = {
    projectEntries: bootstrapped.project.length,
    consensusEntries: bootstrapped.consensus.length,
    taskVersion: bootstrapped.workflow.taskVersion,
    todos: bootstrapped.workflow.todos,
  }

  // Architect handoff + child memory slice.
  const dispatchStartCount = starts.length
  const dispatchEndCount = ends.length
  const archDispatch = await call('team_handoff', { dispatch: true }, main1)
  assert.equal(archDispatch.dispatched, true)
  assert.equal(archDispatch.dispatchedTool, 'architect')
  assert.equal(archDispatch.action, undefined)
  assert.doesNotMatch(JSON.stringify(archDispatch), /TEAM WORKFLOW HANDOFF|TASK\.md 全文/)
  const archStarted = await waitFor(() => starts.slice(dispatchStartCount).find(item => item.parentSessionId === main1.id && item.role === 'architect'), 'architect dispatch start')
  await wait(250)
  if (ctx.agents.get(archStarted.id) !== undefined) ctx.subagents.interrupt(archStarted.id, { kind: 'ancestor', agent: main1 })
  const archEnded = await waitFor(() => ends.slice(dispatchEndCount).find(item => item.id === archStarted.id), 'architect dispatch end')
  assert.equal(archEnded.stopReason, 'aborted')
  const arch = { started: archStarted, assembly: await archStarted.assembly }
  summary.checks.dispatch = { dispatched: true, compactResultChars: JSON.stringify(archDispatch).length, promptLeaked: false }
  const archSlice = arch.assembly.memorySlice
  assert.match(archSlice, /PROJECT_SENTINEL_P3/)
  for (const token of ['REVIEW_SENTINEL_P3', 'IMPL_SENTINEL_P3', 'RELEASE_SENTINEL_P3', 'TOKEN_SENTINEL_P3', 'GENERAL_SENTINEL_P3']) assert.match(archSlice, new RegExp(token))
  summary.roleSlices.architect = { order: arch.assembly.memoryOrder, hasProject: archSlice.includes(SENTINELS.project), hasConsensus: archSlice.includes(SENTINELS.review) }
  emitCompleted(main1, arch.started.id, 'Architect TASK.md ready')
  let status1 = await waitStatus(main1, s => s.nextRole === 'guardian', 'Guardian after Architect')

  // Guardian slice: review standards only (+ its previous verdict section), not project/implementation/release/token/general.
  const guardHandoff = await call('team_handoff', {}, main1)
  const guardian = await spawnAction(main1, guardHandoff.action, 'guardian')
  const guardSlice = guardian.assembly.memorySlice
  assert.match(guardSlice, /REVIEW_SENTINEL_P3/)
  assert.match(guardSlice, /上次审查结论/)
  for (const token of ['PROJECT_SENTINEL_P3', 'IMPL_SENTINEL_P3', 'RELEASE_SENTINEL_P3', 'TOKEN_SENTINEL_P3', 'GENERAL_SENTINEL_P3']) {
    assert.doesNotMatch(guardSlice, new RegExp(token))
  }
  summary.roleSlices.guardian = { order: guardian.assembly.memoryOrder, hasReview: guardSlice.includes(SENTINELS.review), hasPreviousVerdict: guardSlice.includes('上次审查结论') }
  await call('team_record_review', PASS, main1)
  status1 = await waitStatus(main1, s => s.phase === 'implementation' && s.nextRole === 'coder', 'implementation after plan pass')
  const planMemory = await call('team_read_memory', { layer: 'project', query: '方案通过' }, main1)
  assert.ok(planMemory.project.some(entry => entry.text.startsWith('方案通过：') && entry.source === 'trigger:plan-passed'))

  // Coder slice: implementation conventions + TASK.md summary, not project/review/release/token/general.
  const coderHandoff = await call('team_handoff', {}, main1)
  const coder = await spawnAction(main1, coderHandoff.action, 'coder')
  const coderSlice = coder.assembly.memorySlice
  assert.match(coderSlice, /IMPL_SENTINEL_P3/)
  assert.match(coderSlice, /TASK\.md/)
  assert.match(coderSlice, /P0 验证记忆跨会话恢复/)
  for (const token of ['PROJECT_SENTINEL_P3', 'REVIEW_SENTINEL_P3', 'RELEASE_SENTINEL_P3', 'TOKEN_SENTINEL_P3', 'GENERAL_SENTINEL_P3', 'PASS_SUMMARY_SENTINEL']) {
    assert.doesNotMatch(coderSlice, new RegExp(token))
  }
  summary.roleSlices.coder = { order: coder.assembly.memoryOrder, hasImplementation: coderSlice.includes(SENTINELS.implementation), hasTaskState: coderSlice.includes('TASK.md') }
  emitCompleted(main1, coder.started.id, 'Coder implemented and tested')
  status1 = await waitStatus(main1, s => s.phase === 'implementation' && s.nextRole === 'guardian', 'Guardian after Coder')
  await call('team_record_review', PASS, main1)
  status1 = await waitStatus(main1, s => s.phase === 'release' && s.nextRole === 'ops', 'release after final review pass')
  const finalMemory = await call('team_read_memory', { layer: 'project', query: '终审通过' }, main1)
  assert.ok(finalMemory.project.some(entry => entry.text.startsWith('终审通过：') && entry.source === 'trigger:final-review-passed'))

  // Ops slice: release + token-location conventions only.
  const opsHandoff = await call('team_handoff', {}, main1)
  const ops = await spawnAction(main1, opsHandoff.action, 'ops')
  const opsSlice = ops.assembly.memorySlice
  assert.match(opsSlice, /RELEASE_SENTINEL_P3/)
  assert.match(opsSlice, /TOKEN_SENTINEL_P3/)
  for (const token of ['PROJECT_SENTINEL_P3', 'REVIEW_SENTINEL_P3', 'IMPL_SENTINEL_P3', 'GENERAL_SENTINEL_P3', 'PASS_SUMMARY_SENTINEL']) {
    assert.doesNotMatch(opsSlice, new RegExp(token))
  }
  summary.roleSlices.ops = { order: ops.assembly.memoryOrder, hasRelease: opsSlice.includes(SENTINELS.release), hasTokens: opsSlice.includes(SENTINELS.tokens) }
  emitCompleted(main1, ops.started.id, 'Ops release checklist prepared; no external action executed.')
  status1 = await waitStatus(main1, s => s.status === 'completed' && s.phase === 'done', 'completed after Ops')
  const releaseMemory = await call('team_read_memory', { layer: 'project', query: '发布流程完成' }, main1)
  assert.ok(releaseMemory.project.some(entry => entry.text.startsWith('发布流程完成：') && entry.source === 'trigger:release-completed'))
  const memoryFile = JSON.parse(readFileSync(join(workspace, '.dsh', 'team-workflow', 'memory.json'), 'utf8'))
  assert.equal(memoryFile.workflow.status, 'completed')
  assert.equal(memoryFile.workflow.taskVersion.startsWith('sha256:'), true)
  assert.ok(memoryFile.stats.lastCompactedAt)
  summary.checks.triggers = {
    planPassed: true,
    finalReviewPassed: true,
    releaseCompleted: true,
    memoryFile: join(workspace, '.dsh', 'team-workflow', 'memory.json'),
    stats: memoryFile.stats,
    workflowSnapshot: { status: memoryFile.workflow.status, phase: memoryFile.workflow.phase, taskVersion: memoryFile.workflow.taskVersion, reviewCount: memoryFile.workflow.reviewCount },
  }

  // -------------------------------------------------------------------------
  // New main Session in the same workspace: first prompt assembly already has
  // project memory + completed workflow snapshot before any tool is called.
  // -------------------------------------------------------------------------
  await handles.shift().dispose()
  trace('creating main2 for cross-session recovery + HITL')
  const main2 = await createMain()
  const main2Scope = scopeOf(main2.ctx)
  const main2Assembly = await ctx.systemPrompt.assemble({ session: main2.session, scope: main2Scope })
  const main2StaticMemory = main2Assembly.sections.find(section => section.name === 'team-workflow:memory-slice')?.text ?? ''
  const main2DynamicContext = main2Assembly.contexts.find(context => context.name === 'team-workflow:memory-context')?.text ?? ''
  const main2Memory = `${main2StaticMemory}\n${main2DynamicContext}`.trim()
  assert.match(main2Memory, /PROJECT_SENTINEL_P3/)
  assert.match(main2Memory, /最近工作流状态/)
  assert.match(main2Memory, /阶段 3 记忆工作流/)
  assert.match(main2Memory, /completed/)
  assert.match(main2Memory, /PASS_SUMMARY_SENTINEL/)
  const recoveredWorkflow = await call('team_read_memory', { layer: 'workflow' }, main2)
  assert.equal(recoveredWorkflow.workflow.status, 'completed')
  summary.checks.newSessionRecovery = {
    sectionExists: true,
    contextExists: main2Assembly.contexts.some(context => context.name === 'team-workflow:memory-context'),
    characters: main2Memory.length,
    hasProjectMemory: main2Memory.includes('PROJECT_SENTINEL_P3'),
    hasWorkflowState: main2Memory.includes('最近工作流状态') && main2Memory.includes('completed'),
    taskVersion: recoveredWorkflow.workflow.taskVersion,
    priorTitle: recoveredWorkflow.workflow.title,
  }

  // -------------------------------------------------------------------------
  // HITL hard nodes on main2: fake shell tool proves execution never happens
  // before approval; the approval answerer is a scoped approval/request
  // waterfall listener using the real dsh-user-approval service.
  // -------------------------------------------------------------------------
  fakeShellDisposer = ctx.tools.register({
    name: 'pwsh',
    description: 'Verification-only fake shell whose body records that it ran.',
    parameters: { type: 'object', additionalProperties: true },
    output: {
      schema: { type: 'object', properties: { ran: { type: 'boolean' }, command: { type: 'string' } }, required: ['ran', 'command'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      fakeShellCalls.push(String((args).command))
      return { ran: true, command: String((args).command) }
    },
  })
  await call('team_begin', {
    title: '阶段 3 HITL 验证',
    request: '验证发布硬拦截、approval 批准和 ask 节点。',
    change_type: 'new-feature',
    background: '所有发布动作必须获得一次性批准。',
  }, main2)

  // AGENTS.md hard rule: before the final Guardian pass, commit/tag/push and
  // publish are denied even before approval is considered.
  const earlyBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `verify-p3-early-push-${randomUUID()}`, name: 'pwsh', arguments: JSON.stringify({ command: 'git push origin main' }) }],
    agent: main2,
    signal: AbortSignal.timeout(15_000),
  })
  const earlyResult = earlyBatch.results[0]?.result
  assert.equal(earlyResult.isError, true)
  const earlyText = (earlyResult.content ?? []).map(block => block.type === 'text' ? block.text : '').join('')
  assert.match(earlyText, /TEAM_WORKFLOW_PASS_REQUIRED/)
  assert.equal(fakeShellCalls.length, 0)
  assert.equal((await call('team_status', {}, main2)).pendingApprovals.length, 0)
  summary.hitl.beforeFinalPass = { denied: true, fakeShellExecutions: fakeShellCalls.length, reason: 'TEAM_WORKFLOW_PASS_REQUIRED' }

  // Reach a real final Guardian pass through the gate before testing approval.
  const passArchHandoff = await call('team_handoff', {}, main2)
  const passArch = await spawnAction(main2, passArchHandoff.action, 'pass-gate architect')
  writeFileSync(join(workspace, 'TASK.md'), `${TASK_MD}\n\n<!-- pass-gate run -->\n`, 'utf8')
  emitCompleted(main2, passArch.started.id, 'Architect TASK.md ready')
  await waitStatus(main2, s => s.nextRole === 'guardian', 'pass-gate Guardian')
  await call('team_record_review', PASS, main2)
  const passCoderHandoff = await call('team_handoff', {}, main2)
  const passCoder = await spawnAction(main2, passCoderHandoff.action, 'pass-gate coder')
  emitCompleted(main2, passCoder.started.id, 'Coder implemented')
  await waitStatus(main2, s => s.nextRole === 'guardian' && s.phase === 'implementation', 'pass-gate final Guardian')
  await call('team_record_review', PASS, main2)
  await waitStatus(main2, s => s.phase === 'release' && s.nextRole === 'ops', 'pass-gate release')

  ctx.approval.setPolicy(main2, 'ask')
  main2.session.append('turn/start', { turn: 1 })

  // The real userQuestions.ask path with a test answerer.
  const asked = await call('team_ask_user', {
    question: '在两个发布方案中选择哪一个？',
    header: '发布选择',
    options: ['方案 A', '方案 B'],
    context: '这是真歧义，必须由用户拍板。',
  }, main2)
  assert.equal(questionRequests.length, 1)
  assert.equal(asked.answer, '方案 A')
  const askedMemory = await call('team_read_memory', { layer: 'project', query: '在两个发布方案中选择哪一个' }, main2)
  assert.ok(askedMemory.project.some(entry => entry.text.includes('→ 方案 A') && entry.source === 'trigger:user-decision'))

  const runShell = async command => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `verify-p3-shell-${randomUUID()}`, name: 'pwsh', arguments: JSON.stringify({ command }) }],
      agent: main2,
      signal: AbortSignal.timeout(15_000),
    })
    return batch.results[0]?.result
  }
  const denied = await runShell('git push origin main')
  assert.equal(denied.isError, true)
  const deniedText = (denied.content ?? []).map(block => block.type === 'text' ? block.text : '').join('')
  assert.match(deniedText, /TEAM_HITL_APPROVAL_REQUIRED/)
  assert.match(deniedText, /team_request_approval/)
  assert.equal(fakeShellCalls.length, 0, 'blocked publish must not reach the tool body')
  let st2 = await call('team_status', {}, main2)
  assert.equal(st2.pendingApprovals.length, 1)
  assert.equal(st2.pendingApprovals[0].status, 'pending')
  const pushApproval = st2.pendingApprovals[0]
  await assert.rejects(call('team_handoff', {}, main2), /HITL_APPROVAL_REQUIRED/)
  summary.hitl.beforeApproval = { exit: deniedText.includes('TEAM_HITL_APPROVAL_REQUIRED'), fakeShellExecutions: fakeShellCalls.length, pendingApprovalId: pushApproval.id }

  // Allowed-once: the real approval.request uses our scoped test answerer.
  approvalOutcomes.push('allowed-once')
  const granted = await call('team_request_approval', { approval_id: pushApproval.id }, main2)
  assert.equal(granted.outcome, 'allowed-once')
  assert.equal(granted.approved, true)
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].agent, main2)
  assert.equal(granted.pendingApprovals.length, 0)
  assert.equal(granted.approvedGrants.length, 1)
  const approvedHandoff = await call('team_handoff', {}, main2)
  assert.match(approvedHandoff.action.arguments.prompt, /已获用户一次性批准的动作/)
  assert.match(approvedHandoff.action.arguments.prompt, /git push origin main/)
  const allowed = await runShell('git push origin main')
  assert.equal(allowed.isError, false)
  assert.equal(allowed.value.ran, true)
  assert.equal(fakeShellCalls.length, 1, 'approved command runs exactly once')
  st2 = await call('team_status', {}, main2)
  assert.equal(st2.approvedGrants.length, 0)
  assert.equal(st2.recentApprovalActions.at(-1).status, 'consumed')
  summary.hitl.allowedOnce = { approvalResult: granted.outcome, requestCount: approvalRequests.length, executions: fakeShellCalls.length, consumed: true }

  // A different external publish is blocked again; a rejected approval escalates.
  const deniedAgain = await runShell('npm publish --access public')
  assert.equal(deniedAgain.isError, true)
  assert.equal(fakeShellCalls.length, 1)
  st2 = await call('team_status', {}, main2)
  assert.equal(st2.pendingApprovals.length, 1)
  const publishApproval = st2.pendingApprovals[0]
  assert.notEqual(publishApproval.id, pushApproval.id)
  approvalOutcomes.push('rejected')
  const rejected = await call('team_request_approval', { approval_id: publishApproval.id }, main2)
  assert.equal(rejected.outcome, 'rejected')
  assert.equal(rejected.approved, false)
  assert.equal(rejected.status, 'escalated')
  assert.equal(rejected.escalation.reason, 'approval_rejected')
  await assert.rejects(call('team_handoff', {}, main2), /gate is closed/)
  assert.equal(fakeShellCalls.length, 1)
  const decisions = await call('team_read_memory', { layer: 'project', query: '用户批准' }, main2)
  assert.ok(decisions.project.some(entry => entry.text.includes('allowed-once')))
  assert.ok(decisions.project.some(entry => entry.text.includes('rejected')))
  summary.hitl.rejected = { approvalResult: rejected.outcome, escalated: rejected.status === 'escalated', executionAfterReject: fakeShellCalls.length, reason: rejected.escalation.reason }
  summary.hitl.askUser = { requests: questionRequests.length, answer: asked.answer, recorded: true }
  main2.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  summary.ok = true
  out(JSON.stringify(summary, null, 2))
} catch (error) {
  writeSync(2, `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  try { fakeShellDisposer?.() } catch {}
  for (const handle of handles) {
    try { await handle.dispose() } catch {}
  }
  if (booted !== undefined) {
    try { await booted.shutdown.shutdown(process.exitCode ?? 0) } catch {}
  }
  if (fixture !== undefined) {
    try { rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
    catch (error) { writeSync(2, `[verify-phase3] note: temp workspace remains: ${error.message}\n`) }
  }
  process.exit(process.exitCode ?? 0)
}
