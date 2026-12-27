import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Config as ToolsConfig, MEMORY_CONTEXT_NAME, MEMORY_SECTION_NAME, PROTOCOL_SECTION_NAME, apply } from '../lib/workflow-tools.js'

const TASK_MD = [
  '# TASK.md — 示例任务',
  '',
  '## 1. 需求概述',
  '实现一个最小修复。',
  '## 2. 技术选型',
  '使用现有实现。',
  '## 3. 模块设计',
  '只改一个模块。',
  '## 4. 任务拆分',
  '- P0 修复并补测试。',
  '## 5. 验收标准',
  '1. 现有测试通过。',
].join('\n')

const FAIL_REVIEW = {
  verdict: 'fail',
  issues: [{ section: '## 5. 验收标准', severity: 'major', comment: '缺少失败的回归测试。' }],
  summary: '需要补回归测试。',
}
const PASS_REVIEW = { verdict: 'pass', issues: [], summary: '通过验收标准。' }

function createHarness(workspace, options = {}) {
  const tools = new Map()
  const listeners = new Map()
  const roleByCtx = new WeakMap()
  const agents = new Map()
  const sections = []
  const localEffects = []
  const approvalRequests = []
  const approvalOutcomes = []
  const questionRequests = []
  const userAnswers = []
  const childSections = new Map()
  const childContexts = new Map()
  const mainContexts = []
  const approvalPolicy = { value: options.approvalPolicy }
  const mainCtx = {
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      context(section) {
        mainContexts.push(section)
        return () => {}
      },
    },
  }
  const main = {
    id: 'main-session',
    ctx: mainCtx,
    session: { header: { cwd: workspace, origin: 'user' } },
  }
  agents.set(main.id, main)

  const ctx = {
    tools: {
      register(tool) {
        assert.equal(tools.has(tool.name), false, `duplicate tool ${tool.name}`)
        tools.set(tool.name, tool)
        return () => {}
      },
      execute: options.toolsExecute ?? (async () => { throw new Error('tools.execute not configured') }),
    },
    agents: { get(id) { return agents.get(id) }, list() { return [...agents.values()] } },
    subagents: {
      namesOf(agent) {
        assert.equal(typeof agent.name, 'string')
        return { self: agent.name }
      },
      rootOf() { return main },
    },
    agentPresets: {
      composedPreset(agentCtx) {
        if (agentCtx === mainCtx) return 'standard'
        return roleByCtx.get(agentCtx)
      },
    },
    systemPrompt: { section() { return () => {} } },
    approval: {
      async request(request) {
        approvalRequests.push(request)
        return approvalOutcomes.shift() ?? 'unavailable'
      },
      overrideOf(_session) {
        return approvalPolicy.value
      },
    },
    userQuestions: {
      async ask(request) {
        questionRequests.push(request)
        const next = userAnswers.shift()
        if (next === undefined) throw new Error('no queued test answer')
        return next
      },
    },
    on(event, listener) {
      const entries = listeners.get(event) ?? []
      entries.push(listener)
      listeners.set(event, entries)
      return () => {}
    },
    effect(callback) {
      const result = callback()
      if (typeof result === 'function') localEffects.push(result)
    },
    logger: { warn() {} },
  }
  apply(ctx, options.config ?? {})

  const emit = (event, payload) => {
    for (const listener of listeners.get(event) ?? []) listener(payload)
  }
  const call = async (name, args) => {
    const tool = tools.get(name)
    assert.ok(tool, `missing tool ${name}`)
    return tool.execute(args, { signal: AbortSignal.timeout(15_000), agent: main })
  }
  const addChild = (id, role, name) => {
    const ownSections = []
    const ownContexts = []
    const childCtx = {
      marker: id,
      systemPrompt: {
        section(section) {
          ownSections.push(section)
          return () => {}
        },
        context(section) {
          ownContexts.push(section)
          return () => {}
        },
      },
      tools: { restrict() { return () => {} } },
    }
    childSections.set(id, ownSections)
    childContexts.set(id, ownContexts)
    roleByCtx.set(childCtx, role)
    const child = {
      id,
      name,
      ctx: childCtx,
      session: { header: { cwd: workspace, origin: 'subagent' } },
    }
    agents.set(id, child)
    return child
  }
  return { ctx, tools, listeners, sections, mainContexts, main, emit, call, addChild, approvalRequests, approvalOutcomes, questionRequests, userAnswers, childSections, childContexts, setApprovalPolicy(next) { approvalPolicy.value = next } }
}

async function reachReleaseGate(h, workspace, prefix) {
  writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
  const arch = h.addChild(`${prefix}-arch`, 'architect', 'team-architect')
  h.emit('subagent/start', { parentSessionId: h.main.id, id: arch.id })
  h.emit('subagent/end', { parentSessionId: h.main.id, id: arch.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'plan ready' }] })
  const plan = await h.call('team_record_review', PASS_REVIEW)
  assert.equal(plan.nextRole, 'coder')
  const coder = h.addChild(`${prefix}-coder`, 'coder', 'team-coder')
  h.emit('subagent/start', { parentSessionId: h.main.id, id: coder.id })
  h.emit('subagent/end', { parentSessionId: h.main.id, id: coder.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'implemented' }] })
  const release = await h.call('team_record_review', PASS_REVIEW)
  assert.equal(release.phase, 'release')
  return release
}

test('gate tools expose the full slow handoff loop, automatic Guardian verdict capture and capped rounds', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    assert.deepEqual([...h.tools.keys()].sort(), [
      'team_add_memory', 'team_ask_user', 'team_begin', 'team_escalate', 'team_handoff',
      'team_read_memory', 'team_record_review', 'team_request_approval', 'team_status',
    ])

    // An orchestrator (non-role) gets exactly one protocol section; the main Session is not origin=subagent.
    h.emit('agent/created', { agent: h.main, source: 'startup' })
    const protocol = h.sections.find(section => section.name === PROTOCOL_SECTION_NAME)
    assert.ok(protocol)
    assert.match(protocol.text, /team_handoff/)
    assert.match(protocol.text, /最多 3 轮/)
    assert.match(protocol.text, /快路径/)
    assert.match(protocol.text, /不要伪造 Guardian 的 pass/)

    const empty = await h.call('team_status', {})
    assert.equal(empty.active, false)

    const begun = await h.call('team_begin', {
      title: '添加最小修复',
      request: '实现功能并证明验收标准。',
      change_type: 'new-feature',
      background: '这是测试项目的背景。',
    })
    assert.equal(begun.mode, 'slow')
    assert.equal(begun.phase, 'plan')
    assert.equal(begun.round, 1)
    assert.equal(begun.nextRole, 'architect')
    assert.equal(begun.roundLimit, 3)
    assert.ok(existsSync(begun.stateFile))
    assert.equal(JSON.parse(readFileSync(begun.stateFile, 'utf8')).nextRole, 'architect')

    // First handoff: no TASK.md yet; only Architect is allowed.
    const first = await h.call('team_handoff', {})
    assert.equal(first.role, 'architect')
    assert.equal(first.childReused, false)
    assert.equal(first.taskMode, 'full')
    assert.equal(first.action.tool, 'architect')
    assert.equal(first.action.arguments.name, 'team-architect')
    assert.match(first.action.arguments.prompt, /TASK\.md 尚不存在/)
    assert.match(first.action.arguments.prompt, /这是测试项目的背景/)
    await assert.rejects(h.call('team_handoff', { role: 'guardian' }), /Gate blocked guardian/)

    // Simulate the delegate tool spawning Architect; the start hook records the
    // real child name and the completion hook opens the Guardian gate.
    h.addChild('child-arch', 'architect', 'team-architect')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'child-arch' })
    let status = await h.call('team_status', {})
    assert.deepEqual(status.children.map(child => [child.role, child.name]), [['architect', 'team-architect']])
    writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-arch',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'TASK.md 已写入。' }],
    })
    status = await h.call('team_status', {})
    assert.equal(status.nextRole, 'guardian')
    assert.equal(status.phase, 'plan')
    assert.equal(status.round, 1)
    assert.equal(status.lastCompletion.role, 'architect')

    const toGuardian = await h.call('team_handoff', {})
    assert.equal(toGuardian.role, 'guardian')
    assert.equal(toGuardian.action.tool, 'guardian')
    assert.equal(toGuardian.action.arguments.name, 'team-guardian')
    assert.match(toGuardian.action.arguments.prompt, /实现一个最小修复/)
    assert.match(toGuardian.action.arguments.prompt, /（尚无 Guardian 结论）/)

    // Simulate Guardian's completion. The subagent/end hook parses the final
    // text automatically and the gate returns to the upstream Architect.
    h.addChild('child-guard', 'guardian', 'team-guardian')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'child-guard' })
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-guard',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '```json\n' + JSON.stringify(FAIL_REVIEW) + '\n```' }],
    })
    status = await h.call('team_status', {})
    assert.equal(status.nextRole, 'architect')
    assert.equal(status.round, 2)
    assert.equal(status.lastReview.verdict, 'fail')
    assert.equal(status.lastReview.round, 1)
    assert.equal(status.reviewCount, 1)

    const revision = await h.call('team_handoff', {})
    assert.equal(revision.role, 'architect')
    assert.equal(revision.phase, 'plan')
    assert.equal(revision.round, 2)
    assert.equal(revision.childReused, true)
    assert.equal(revision.action.tool, 'send_message')
    assert.equal(revision.taskMode, 'delta')
    assert.equal(revision.action.arguments.agent, 'team-architect')
    assert.match(revision.action.arguments.message, /"verdict": "fail"/)
    assert.match(revision.action.arguments.message, /缺少失败的回归测试/)
    assert.match(revision.action.arguments.message, /本轮自动增量摘要/)
    assert.match(revision.action.arguments.message, /TASK\.md 本轮增量/)
    assert.doesNotMatch(revision.action.arguments.message, /--- BEGIN TASK\.md ---/)
    // Default continuation is a compact delta, so the prior TASK.md full text is not resent.
    assert.doesNotMatch(revision.action.arguments.message, /实现一个最小修复/)

    // A second Architect completion reaches Guardian again. The gate hands
    // back send_message to the SAME Guardian child (no new spawn) and an
    // incremental handoff is possible because that child session already exists.
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-arch',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '已按 issues 修订 TASK.md。' }],
    })
    const guardianAgain = await h.call('team_handoff', {
      task_mode: 'delta',
      task_delta: '验收标准第 2 条新增失败回归测试。',
    })
    assert.equal(guardianAgain.role, 'guardian')
    assert.equal(guardianAgain.round, 2)
    assert.equal(guardianAgain.childReused, true)
    assert.equal(guardianAgain.action.tool, 'send_message')
    assert.equal(guardianAgain.action.arguments.agent, 'team-guardian')
    assert.match(guardianAgain.action.arguments.message, /task_mode: delta/)
    assert.match(guardianAgain.action.arguments.message, /验收标准第 2 条新增失败回归测试/)
    assert.match(guardianAgain.action.arguments.message, /"verdict": "fail"/)
    assert.equal(status.children.filter(child => child.role === 'guardian').length, 1)

    // Round 2 fail -> round 3 Architect; round 3 fail -> terminal escalation.
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-guard',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: JSON.stringify(FAIL_REVIEW) }],
    })
    status = await h.call('team_status', {})
    assert.equal(status.round, 3)
    assert.equal(status.nextRole, 'architect')
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-arch',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '第二轮修订完成。' }],
    })
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-guard',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: JSON.stringify(FAIL_REVIEW) }],
    })
    status = await h.call('team_status', {})
    assert.equal(status.status, 'escalated')
    assert.equal(status.phase, 'escalated')
    assert.equal(status.nextRole, null)
    assert.equal(status.escalation.reason, 'max_rounds')
    assert.equal(status.reviewCount, 3)
    assert.equal(status.duplicateSpawnCount, 0)
    await assert.rejects(h.call('team_handoff', {}), /gate is closed/)

    // Restarting the gate on the same Session resets state. A confirmed local
    // small bug goes straight to Coder and never invokes Architect/Guardian.
    const fast = await h.call('team_begin', {
      title: '修复确定的空指针',
      request: '修复 foo() 在 null 上传入时的本地小 bug。',
      change_type: 'small-bug',
      confirmed_small_bug: true,
      local_only: true,
      background: '复现步骤已经给出。',
    })
    assert.equal(fast.mode, 'fast')
    assert.equal(fast.phase, 'fast-fix')
    assert.equal(fast.nextRole, 'coder')
    assert.match(fast.decision, /快路径/)
    await assert.rejects(h.call('team_handoff', { role: 'architect' }), /Gate blocked architect/)
    await assert.rejects(h.call('team_handoff', { role: 'guardian' }), /Gate blocked guardian/)
    const fastHandoff = await h.call('team_handoff', {})
    assert.equal(fastHandoff.role, 'coder')
    assert.equal(fastHandoff.action.tool, 'coder')
    assert.equal(fastHandoff.action.arguments.name, 'team-coder')
    assert.match(fastHandoff.action.arguments.prompt, /快路径/)
    assert.match(fastHandoff.action.arguments.prompt, /不要自行启动 Architect\/Guardian/)
    h.addChild('child-coder', 'coder', 'team-coder')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'child-coder' })
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-coder',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '已修复并补充回归测试。' }],
    })
    status = await h.call('team_status', {})
    assert.equal(status.status, 'completed')
    assert.equal(status.phase, 'done')
    assert.equal(status.nextRole, null)
    assert.equal(status.reviewCount, 0)
    assert.equal(status.lastReview, null)
    assert.deepEqual(status.children.map(child => child.role), ['coder'])
    await assert.rejects(h.call('team_handoff', {}), /gate is closed/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('manual review fallback and explicit escalation work only while the gate is open', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    await h.call('team_begin', {
      title: '手动回填测试',
      request: '实现并审查。',
      change_type: 'uncertain',
    })
    await assert.rejects(h.call('team_record_review', { ...PASS_REVIEW }), /Gate expects architect/)
    h.addChild('child-arch', 'architect', 'team-architect')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'child-arch' })
    writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'child-arch',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'TASK.md ready' }],
    })
    await assert.rejects(
      h.call('team_record_review', { verdict: 'fail', summary: 'x', issues: [] }),
      /at least one issue/,
    )
    const recorded = await h.call('team_record_review', PASS_REVIEW)
    assert.equal(recorded.nextRole, 'coder')
    assert.equal(recorded.phase, 'implementation')
    assert.equal(recorded.lastReview.verdict, 'pass')
    assert.equal(recorded.reviewCount, 1)

    const escalated = await h.call('team_escalate', {
      reason: 'needs_user',
      message: '需求范围存在歧义，请用户确认。',
    })
    assert.equal(escalated.status, 'escalated')
    assert.equal(escalated.escalation.reason, 'needs_user')
    assert.equal(escalated.nextRole, null)
    await assert.rejects(h.call('team_escalate', { reason: 'other', message: '再停一次' }), /already escalated/)
    await assert.rejects(h.call('team_handoff', {}), /gate is closed/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('role memory slice providers are registered on the Agent scope and read the shared memory store', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    await h.call('team_begin', {
      title: '切片测试',
      request: '验证角色记忆切片。',
      change_type: 'new-feature',
    })
    await h.call('team_add_memory', { layer: 'project', text: 'ARCH_PROJECT_SENTINEL' })
    await h.call('team_add_memory', { layer: 'consensus', text: 'GUARD_REVIEW_SENTINEL', category: 'review' })
    await h.call('team_add_memory', { layer: 'consensus', text: 'RELEASE_SENTINEL', category: 'release' })
    const child = h.addChild('child-memory-arch', 'architect', 'team-architect')
    h.emit('agent/created', { agent: child, source: 'startup' })
    const own = h.childSections.get('child-memory-arch')
    const slice = own.find(section => section.name === MEMORY_SECTION_NAME)
    assert.ok(slice, 'architect agent did not get a memory slice section')
    assert.equal(typeof slice.text, 'function')
    assert.equal(slice.interpolate, false)
    const text = slice.text()
    assert.match(text, /团队共识（静态）/)
    assert.match(text, /GUARD_REVIEW_SENTINEL/)
    assert.match(text, /RELEASE_SENTINEL/)
    assert.doesNotMatch(text, /ARCH_PROJECT_SENTINEL/)
    assert.doesNotMatch(text, /团队记忆（项目级/)
    const contexts = h.childContexts.get('child-memory-arch')
    const context = contexts.find(section => section.name === MEMORY_CONTEXT_NAME)
    assert.ok(context, 'architect agent did not get a dynamic memory context')
    assert.equal(typeof context.text, 'function')
    assert.equal(context.interpolate, false)
    const dynamicText = context.text()
    assert.match(dynamicText, /ARCH_PROJECT_SENTINEL/)
    assert.match(dynamicText, /项目记忆/)
    assert.doesNotMatch(dynamicText, /GUARD_REVIEW_SENTINEL/)
    assert.doesNotMatch(dynamicText, /RELEASE_SENTINEL/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('HITL pre-execute gate blocks publish until allowed-once, consumes the grant once, then rejection escalates', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    await h.call('team_begin', {
      title: 'HITL 验证',
      request: '验证对外发布在获批前被拦截。',
      change_type: 'new-feature',
    })
    writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    assert.equal(typeof preExecute, 'function')
    const exec = {
      name: 'pwsh',
      callId: 'call-push-1',
      arguments: { command: 'git push origin main' },
      agent: h.main,
      signal: AbortSignal.timeout(10_000),
    }
    const earlyCommit = await preExecute({ ...exec, arguments: { command: 'git commit -m "early"' } }, async () => ({ kind: 'allow' }))
    assert.equal(earlyCommit.kind, 'deny')
    assert.match(earlyCommit.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    assert.match(earlyCommit.reason, /AGENTS\.md/)
    const earlyPush = await preExecute(exec, async () => ({ kind: 'allow' }))
    assert.equal(earlyPush.kind, 'deny')
    assert.match(earlyPush.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    assert.equal((await h.call('team_status', {})).pendingApprovals.length, 0, 'no approval can override missing final pass')

    // Advance plan → implementation → final review pass → release (the hard
    // gate now allows commit/tag and external publish goes to approval).
    h.addChild('hitl-arch', 'architect', 'team-architect')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'hitl-arch' })
    h.emit('subagent/end', { parentSessionId: h.main.id, id: 'hitl-arch', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'plan ready' }] })
    await h.call('team_record_review', PASS_REVIEW)
    h.addChild('hitl-coder', 'coder', 'team-coder')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'hitl-coder' })
    h.emit('subagent/end', { parentSessionId: h.main.id, id: 'hitl-coder', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'implemented' }] })
    const finalPassStatus = await h.call('team_record_review', PASS_REVIEW)
    assert.equal(finalPassStatus.phase, 'release')
    let commitNextCalls = 0
    const commitAfterPass = await preExecute({ ...exec, callId: 'call-commit', arguments: { command: 'git commit -m "after final pass"' } }, async () => { commitNextCalls++; return { kind: 'allow' } })
    assert.equal(commitAfterPass.kind, 'allow')
    assert.equal(commitNextCalls, 1)
    let nextCalls = 0
    const denied = await preExecute(exec, async () => { nextCalls++; return { kind: 'allow' } })
    assert.equal(denied.kind, 'deny')
    assert.equal(nextCalls, 0, 'the blocked command must not reach the tool body')
    assert.match(denied.reason, /TEAM_HITL_APPROVAL_REQUIRED/)
    assert.match(denied.reason, /team_request_approval/)

    const safe = await preExecute({ ...exec, callId: 'call-status', arguments: { command: 'git status' } }, async () => ({ kind: 'allow' }))
    assert.equal(safe.kind, 'allow')
    assert.equal(nextCalls, 0)

    let status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
    const firstApproval = status.pendingApprovals[0]
    assert.equal(firstApproval.status, 'pending')
    assert.match(status.nextStep, /team_request_approval/)
    await assert.rejects(h.call('team_handoff', {}), /HITL_APPROVAL_REQUIRED/)

    h.approvalOutcomes.push('allowed-once')
    const granted = await h.call('team_request_approval', { approval_id: firstApproval.id })
    assert.equal(granted.outcome, 'allowed-once')
    assert.equal(granted.approved, true)
    assert.equal(granted.pendingApprovals.length, 0)
    assert.equal(granted.approvedGrants.length, 1)
    assert.equal(h.approvalRequests.length, 1)
    assert.equal(h.approvalRequests[0].agent, h.main)
    assert.match(h.approvalRequests[0].reason, /git push origin main/)

    const handoff = await h.call('team_handoff', {})
    assert.match(handoff.action.arguments.prompt, /已获用户一次性批准的动作/)
    assert.match(handoff.action.arguments.prompt, /git push origin main/)

    let allowedCalls = 0
    const allowed = await preExecute({ ...exec, callId: 'call-push-retry' }, async () => { allowedCalls++; return { kind: 'allow' } })
    assert.equal(allowed.kind, 'allow')
    assert.equal(allowedCalls, 1, 'the exact approved command passes once')
    status = await h.call('team_status', {})
    assert.equal(status.approvedGrants.length, 0)
    assert.equal(status.recentApprovalActions.at(-1).status, 'consumed')

    const again = await preExecute({ ...exec, callId: 'call-push-2' }, async () => ({ kind: 'allow' }))
    assert.equal(again.kind, 'deny')
    status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
    const secondApproval = status.pendingApprovals[0]
    assert.notEqual(secondApproval.id, firstApproval.id)
    h.approvalOutcomes.push('rejected')
    const rejected = await h.call('team_request_approval', { approval_id: secondApproval.id })
    assert.equal(rejected.approved, false)
    assert.equal(rejected.status, 'escalated')
    assert.equal(rejected.nextRole, null)
    assert.equal(rejected.escalation.reason, 'approval_rejected')
    await assert.rejects(h.call('team_handoff', {}), /gate is closed/)

    const decisions = await h.call('team_read_memory', { layer: 'project', query: '用户批准' })
    assert.ok(decisions.project.some(entry => entry.text.includes('allowed-once')))
    assert.ok(decisions.project.some(entry => entry.text.includes('rejected')))
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('team_ask_user uses the real userQuestions seam and automatically records a user decision', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    h.userAnswers.push({ answers: [{ id: 'decision', selected: ['方案 A'] }] })
    const answer = await h.call('team_ask_user', {
      question: '选择哪个方案？',
      header: '选择',
      options: ['方案 A (Recommended)', '方案 B'],
      context: '需要用户拍板。',
    })
    assert.equal(h.questionRequests.length, 1)
    assert.equal(h.questionRequests[0].agent, h.main)
    assert.equal(h.questionRequests[0].questions[0].id, 'decision')
    assert.equal(h.questionRequests[0].questions[0].options[0].label, '方案 A (Recommended)')
    assert.equal(answer.answer, '方案 A')
    assert.equal(answer.decisionRecorded, true)
    const memory = await h.call('team_read_memory', { layer: 'project', query: '用户拍板' })
    assert.ok(memory.project.some(entry => entry.text.includes('选择哪个方案？ → 方案 A')))
    assert.ok(memory.project.some(entry => entry.source === 'trigger:user-decision'))

    await h.call('team_add_memory', { layer: 'project', text: '项目事实：使用 pnpm。' })
    await h.call('team_add_memory', { layer: 'project', text: '项目事实：使用 pnpm。' })
    const read = await h.call('team_read_memory', { layer: 'project', query: 'pnpm' })
    assert.equal(read.project.length, 1)
    assert.equal(read.project[0].seenCount, 2)
    await assert.rejects(h.call('team_add_memory', { layer: 'consensus', text: 'x', category: 'not-a-category' }), /category/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('fast-path handoff uses its own brief instead of a stale root TASK.md from another task', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    writeFileSync(join(workspace, 'TASK.md'), '# STALE_ROOT_TASK_SENTINEL\n旧项目的 TASK.md\n', 'utf8')
    const h = createHarness(workspace)
    const begun = await h.call('team_begin', {
      title: '快路径简报测试',
      request: '创建 SMOKE_FILE_SENTINEL 文件。',
      change_type: 'small-bug',
      confirmed_small_bug: true,
      local_only: true,
      background: '确认的本地小修复。',
    })
    assert.equal(begun.mode, 'fast')
    const handoff = await h.call('team_handoff', {})
    assert.equal(handoff.role, 'coder')
    assert.match(handoff.action.arguments.prompt, /快路径任务简报/)
    assert.match(handoff.action.arguments.prompt, /创建 SMOKE_FILE_SENTINEL 文件/)
    assert.doesNotMatch(handoff.action.arguments.prompt, /STALE_ROOT_TASK_SENTINEL/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('slow-path handoff ignores a pre-existing TASK.md that belongs to another workflow until it is rewritten', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    writeFileSync(join(workspace, 'TASK.md'), '# OLD_TASK_SENTINEL\n旧项目的 TASK.md\n', 'utf8')
    const h = createHarness(workspace)
    await h.call('team_begin', {
      title: '新任务',
      request: '新的功能需求。',
      change_type: 'new-feature',
      background: '新项目背景。',
    })
    const first = await h.call('team_handoff', {})
    assert.equal(first.role, 'architect')
    assert.match(first.action.arguments.prompt, /TASK\.md 尚不存在/)
    assert.doesNotMatch(first.action.arguments.prompt, /OLD_TASK_SENTINEL/)

    writeFileSync(join(workspace, 'TASK.md'), '# NEW_TASK_SENTINEL\n## 1. 需求概述\n新任务。\n', 'utf8')
    const second = await h.call('team_handoff', {})
    assert.equal(second.role, 'architect')
    assert.match(second.action.arguments.prompt, /NEW_TASK_SENTINEL/)
    assert.doesNotMatch(second.action.arguments.prompt, /OLD_TASK_SENTINEL/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('named role delegation is hard-gated on an exact, unconsumed team_handoff action', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    await h.call('team_begin', {
      title: '委派硬 gate 测试',
      request: '验证不能绕过 handoff。',
      change_type: 'new-feature',
    })
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    let nextCalls = 0
    const direct = await preExecute({
      name: 'architect',
      arguments: { name: 'team-architect', prompt: '自定义绕过 prompt' },
      agent: h.main,
      callId: 'direct-arch',
      signal: AbortSignal.timeout(10_000),
    }, async () => { nextCalls++; return { kind: 'allow' } })
    assert.equal(direct.kind, 'deny')
    assert.match(direct.reason, /TEAM_WORKFLOW_HANDOFF_REQUIRED/)
    assert.equal(nextCalls, 0)

    const handoff = await h.call('team_handoff', {})
    const tampered = await preExecute({
      name: 'architect',
      arguments: { ...handoff.action.arguments, prompt: `${handoff.action.arguments.prompt}\nTAMPERED` },
      agent: h.main,
      callId: 'tampered-arch',
      signal: AbortSignal.timeout(10_000),
    }, async () => { nextCalls++; return { kind: 'allow' } })
    assert.equal(tampered.kind, 'deny')
    assert.match(tampered.reason, /TEAM_WORKFLOW_HANDOFF_MISMATCH/)
    assert.equal(nextCalls, 0)

    const allowed = await preExecute({
      name: 'architect',
      arguments: handoff.action.arguments,
      agent: h.main,
      callId: 'allowed-arch',
      signal: AbortSignal.timeout(10_000),
    }, async () => { nextCalls++; return { kind: 'allow' } })
    assert.equal(allowed.kind, 'allow')
    assert.equal(nextCalls, 1)

    const duplicate = await preExecute({
      name: 'architect',
      arguments: handoff.action.arguments,
      agent: h.main,
      callId: 'duplicate-arch',
      signal: AbortSignal.timeout(10_000),
    }, async () => { nextCalls++; return { kind: 'allow' } })
    assert.equal(duplicate.kind, 'deny')
    assert.match(duplicate.reason, /TEAM_WORKFLOW_HANDOFF_CONSUMED/)
    assert.equal(nextCalls, 1)

    const wrongRole = await preExecute({
      name: 'coder',
      arguments: { name: 'team-coder', prompt: '直接调用 coder' },
      agent: h.main,
      callId: 'wrong-role',
      signal: AbortSignal.timeout(10_000),
    }, async () => { nextCalls++; return { kind: 'allow' } })
    assert.equal(wrongRole.kind, 'deny')
    assert.match(wrongRole.reason, /TEAM_WORKFLOW_ROLE_NOT_ALLOWED/)
    assert.equal(nextCalls, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('team-workflow-tools Config validates hitl and defaults to on', () => {
  const validate = ToolsConfig['~standard'].validate
  const read = result => {
    assert.equal(result.issues, undefined)
    const value = result.value.hitl
    return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  }
  assert.equal(read(validate({})), 'on')
  assert.equal(read(validate({ hitl: 'off' })), 'off')
  assert.equal(read(validate({ hitl: 'auto' })), 'auto')
  assert.equal(read(validate({ hitl: 'on' })), 'on')
  assert.ok(validate({ hitl: 'bogus' }).issues)
  assert.ok(validate('bogus').issues)
  assert.equal(ToolsConfig.dict.hitl.meta.volatile, true)
})

test('hitl=off bypasses approval for publish and dangerous commands but keeps the final-pass gate', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace, { config: { hitl: 'off' } })
    await h.call('team_begin', { title: 'off 档', request: '验证信任放行。', change_type: 'new-feature' })
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    const exec = (command, callId) => ({
      name: 'pwsh',
      callId,
      arguments: { command },
      agent: h.main,
      signal: AbortSignal.timeout(10_000),
    })
    let nextCalls = 0
    const next = async () => { nextCalls++; return { kind: 'allow' } }
    const earlyPush = await preExecute(exec('git push origin main', 'off-early-push'), next)
    assert.equal(earlyPush.kind, 'deny')
    assert.match(earlyPush.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    const earlyCommit = await preExecute(exec('git commit -m x', 'off-early-commit'), next)
    assert.equal(earlyCommit.kind, 'deny')
    assert.match(earlyCommit.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    assert.equal(nextCalls, 0)
    assert.equal((await h.call('team_status', {})).pendingApprovals.length, 0)

    await reachReleaseGate(h, workspace, 'off')
    for (const [command, callId] of [
      ['git push origin main', 'off-push'],
      ['npm publish --access public', 'off-publish'],
      ['rm -rf build', 'off-rm'],
      ['Remove-Item -Recurse -Force dist', 'off-remove-item'],
    ]) {
      const result = await preExecute(exec(command, callId), next)
      assert.equal(result.kind, 'allow', command)
    }
    assert.equal(nextCalls, 4)
    const status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 0)
    assert.equal(status.recentApprovalActions.length, 0)
    assert.equal(h.approvalRequests.length, 0)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('hitl=auto with effective policy never bypasses approval but still enforces the final-pass gate', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace, { config: { hitl: 'auto' }, approvalPolicy: 'never' })
    await h.call('team_begin', { title: 'auto never', request: 'never 下直接放行。', change_type: 'new-feature' })
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    const exec = (command, callId) => ({
      name: 'pwsh',
      callId,
      arguments: { command },
      agent: h.main,
      signal: AbortSignal.timeout(10_000),
    })
    let nextCalls = 0
    const next = async () => { nextCalls++; return { kind: 'allow' } }
    const earlyPush = await preExecute(exec('git push origin main', 'auto-never-early'), next)
    assert.equal(earlyPush.kind, 'deny')
    assert.match(earlyPush.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    assert.equal(nextCalls, 0)
    assert.equal((await h.call('team_status', {})).pendingApprovals.length, 0)

    await reachReleaseGate(h, workspace, 'auto-never')
    for (const [command, callId] of [
      ['git push origin main', 'auto-never-push'],
      ['npm publish --access public', 'auto-never-publish'],
      ['rm -rf build', 'auto-never-rm'],
    ]) {
      const result = await preExecute(exec(command, callId), next)
      assert.equal(result.kind, 'allow', command)
    }
    assert.equal(nextCalls, 3)
    const status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 0)
    assert.equal(h.approvalRequests.length, 0)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('hitl=auto with effective policy ask runs approval, allows once, then escalates on rejection', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace, { config: { hitl: 'auto' }, approvalPolicy: 'ask' })
    await h.call('team_begin', { title: 'auto ask', request: 'ask 下走审批。', change_type: 'new-feature' })
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    const exec = (command, callId) => ({
      name: 'pwsh',
      callId,
      arguments: { command },
      agent: h.main,
      signal: AbortSignal.timeout(10_000),
    })
    let nextCalls = 0
    const next = async () => { nextCalls++; return { kind: 'allow' } }
    const earlyPush = await preExecute(exec('git push origin main', 'auto-ask-early'), next)
    assert.equal(earlyPush.kind, 'deny')
    assert.match(earlyPush.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    assert.equal(nextCalls, 0)

    await reachReleaseGate(h, workspace, 'auto-ask')
    const denied = await preExecute(exec('git push origin main', 'auto-ask-push'), next)
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /TEAM_HITL_APPROVAL_REQUIRED/)
    assert.equal(nextCalls, 0)
    let status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
    const firstApproval = status.pendingApprovals[0]

    h.approvalOutcomes.push('allowed-once')
    const granted = await h.call('team_request_approval', { approval_id: firstApproval.id })
    assert.equal(granted.approved, true)
    assert.equal(granted.outcome, 'allowed-once')
    assert.equal(h.approvalRequests.length, 1)
    const handoff = await h.call('team_handoff', {})
    assert.match(handoff.action.arguments.prompt, /已获用户一次性批准的动作/)
    assert.match(handoff.action.arguments.prompt, /git push origin main/)
    const allowed = await preExecute(exec('git push origin main', 'auto-ask-push-retry'), next)
    assert.equal(allowed.kind, 'allow')
    assert.equal(nextCalls, 1)
    status = await h.call('team_status', {})
    assert.equal(status.approvedGrants.length, 0)
    assert.equal(status.recentApprovalActions.at(-1).status, 'consumed')

    const secondDenied = await preExecute(exec('npm publish --access public', 'auto-ask-publish'), next)
    assert.equal(secondDenied.kind, 'deny')
    assert.match(secondDenied.reason, /TEAM_HITL_APPROVAL_REQUIRED/)
    assert.equal(nextCalls, 1)
    status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
    const secondApproval = status.pendingApprovals[0]
    h.approvalOutcomes.push('rejected')
    const rejected = await h.call('team_request_approval', { approval_id: secondApproval.id })
    assert.equal(rejected.approved, false)
    assert.equal(rejected.status, 'escalated')
    assert.equal(rejected.escalation.reason, 'approval_rejected')
    assert.equal(nextCalls, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('hitl=auto without any readable policy fails closed into the normal approval gate', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace, { config: { hitl: 'auto' } })
    await h.call('team_begin', { title: 'auto unknown', request: '未知 policy 不得放行。', change_type: 'new-feature' })
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    let nextCalls = 0
    const next = async () => { nextCalls++; return { kind: 'allow' } }
    const early = await preExecute({
      name: 'pwsh',
      callId: 'unknown-early',
      arguments: { command: 'git push origin main' },
      agent: h.main,
      signal: AbortSignal.timeout(10_000),
    }, next)
    assert.equal(early.kind, 'deny')
    assert.match(early.reason, /TEAM_WORKFLOW_PASS_REQUIRED/)
    await reachReleaseGate(h, workspace, 'auto-unknown')
    const result = await preExecute({
      name: 'pwsh',
      callId: 'unknown-push',
      arguments: { command: 'git push origin main' },
      agent: h.main,
      signal: AbortSignal.timeout(10_000),
    }, next)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason, /TEAM_HITL_APPROVAL_REQUIRED/)
    assert.equal(nextCalls, 0)
    const status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('team_status compacts long completions and team_read_memory paginates and summarizes entries', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    const longText = `LONG_TEXT_${'X'.repeat(500)}`
    await h.call('team_add_memory', { layer: 'project', text: longText })
    await h.call('team_add_memory', { layer: 'project', text: 'SHORT_ONE' })
    await h.call('team_add_memory', { layer: 'project', text: 'SHORT_TWO' })
    const page = await h.call('team_read_memory', { layer: 'project', limit: 2, offset: 0 })
    assert.equal(page.paging.detail, 'summary')
    assert.equal(page.paging.layers.project.total, 3)
    assert.equal(page.paging.layers.project.returned, 2)
    assert.equal(page.paging.layers.project.hasMore, true)
    assert.equal(page.project[0].textTruncated, true)
    assert.equal(page.project[0].text.endsWith('…'), true)
    assert.equal(page.project[0].textChars, longText.length)
    assert.equal(page.project[1].textTruncated, false)
    const full = await h.call('team_read_memory', { layer: 'project', limit: 1, offset: 0, detail: 'full' })
    assert.equal(full.paging.detail, 'full')
    assert.equal(full.project[0].text, longText)
    await assert.rejects(h.call('team_read_memory', { layer: 'project', limit: 0 }), /limit/)

    await h.call('team_begin', {
      title: 'compact status', request: '验证长完成摘要被截断。', change_type: 'small-bug',
      confirmed_small_bug: true, local_only: true,
    })
    const coder = h.addChild('compact-coder', 'coder', 'team-coder')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: coder.id })
    const completedText = `${'Y'.repeat(2000)}END`
    h.emit('subagent/end', { parentSessionId: h.main.id, id: coder.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: completedText }] })
    const status = await h.call('team_status', {})
    assert.equal(status.status, 'completed')
    assert.equal(status.lastCompletion.summaryTruncated, true)
    assert.equal(status.lastCompletion.summaryChars, completedText.length)
    assert.equal(status.lastCompletion.summary.length, 601)
    assert.equal(status.lastCompletion.summary.endsWith('…'), true)
    assert.doesNotMatch(status.lastCompletion.summary, /END/)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('team_handoff dispatch executes the generated action via Host tools and returns no full prompt to the orchestrator', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const captured = []
    const h = createHarness(workspace, {
      toolsExecute: async input => {
        captured.push(input)
        return { results: [{ result: { isError: false, content: [{ type: 'text', text: 'started subagent team-architect' }] } }] }
      },
    })
    await h.call('team_begin', { title: 'dispatch 测试', request: '验证服务端委派。', change_type: 'new-feature' })
    writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
    const result = await h.call('team_handoff', { dispatch: true })
    assert.equal(result.dispatched, true)
    assert.equal(result.dispatchedTool, 'architect')
    assert.equal(result.target, 'team-architect')
    assert.equal(result.dispatchResult.isError, false)
    assert.equal(result.dispatchResult.summary, 'started subagent team-architect')
    assert.equal(result.action, undefined)
    assert.doesNotMatch(JSON.stringify(result), /TEAM WORKFLOW HANDOFF|TASK\.md 全文|这是本轮全部交接依据/)
    assert.equal(captured.length, 1)
    assert.equal(captured[0].calls[0].name, 'architect')
    assert.equal(captured[0].agent, h.main)
    const dispatchedArgs = JSON.parse(captured[0].calls[0].arguments)
    assert.equal(dispatchedArgs.name, 'team-architect')
    assert.match(dispatchedArgs.prompt, /\[TEAM WORKFLOW HANDOFF\]/)
    assert.match(dispatchedArgs.prompt, /TASK\.md 全文/)
    const status = await h.call('team_status', {})
    assert.equal(status.handoffCount, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('send_message continuation is hard-gated on the exact unconsumed handoff message and child', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace)
    await h.call('team_begin', { title: '续接硬 gate', request: '验证 send_message 不可绕过 handoff。', change_type: 'new-feature' })
    writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    const next = async () => ({ kind: 'allow' })
    const exec = (name, args, callId) => ({ name, arguments: args, agent: h.main, callId, signal: AbortSignal.timeout(10_000) })

    const h1 = await h.call('team_handoff', {})
    const wrongSend = await preExecute(exec('send_message', { agent: 'team-architect', message: '绕过交接' }, 'send-wrong-phase'), next)
    assert.equal(wrongSend.kind, 'deny')
    assert.match(wrongSend.reason, /TEAM_WORKFLOW_HANDOFF_MISMATCH/)
    const archNext = await preExecute(exec('architect', h1.action.arguments, 'arch-start'), next)
    assert.equal(archNext.kind, 'allow')
    h.addChild('arch-reuse', 'architect', 'team-architect')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'arch-reuse' })
    h.emit('subagent/end', { parentSessionId: h.main.id, id: 'arch-reuse', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'plan ready' }] })

    const h2 = await h.call('team_handoff', {})
    assert.equal(h2.action.tool, 'guardian')
    const guardNext = await preExecute(exec('guardian', h2.action.arguments, 'guard-start'), next)
    assert.equal(guardNext.kind, 'allow')
    h.addChild('guard-reuse', 'guardian', 'team-guardian')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: 'guard-reuse' })
    h.emit('subagent/end', {
      parentSessionId: h.main.id,
      id: 'guard-reuse',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: JSON.stringify({ verdict: 'fail', issues: [{ section: '§5', severity: 'minor', comment: '补充实现细节' }], summary: '需要修订' }) }],
    })
    const h3 = await h.call('team_handoff', { task_mode: 'delta', task_delta: '补充实现细节。' })
    assert.equal(h3.role, 'architect')
    assert.equal(h3.taskMode, 'delta')
    assert.equal(h3.action.tool, 'send_message')
    assert.equal(h3.action.arguments.agent, 'team-architect')

    let nextCalls = 0
    const countedNext = async () => { nextCalls++; return { kind: 'allow' } }
    const tampered = await preExecute(exec('send_message', { ...h3.action.arguments, message: `${h3.action.arguments.message}\nTAMPERED` }, 'send-tamper'), countedNext)
    assert.equal(tampered.kind, 'deny')
    assert.match(tampered.reason, /TEAM_WORKFLOW_HANDOFF_MISMATCH/)
    const wrongAgent = await preExecute(exec('send_message', { ...h3.action.arguments, agent: 'team-coder' }, 'send-agent'), countedNext)
    assert.equal(wrongAgent.kind, 'deny')
    assert.match(wrongAgent.reason, /TEAM_WORKFLOW_HANDOFF_MISMATCH/)
    assert.equal(nextCalls, 0)

    const allowed = await preExecute(exec('send_message', h3.action.arguments, 'send-exact'), countedNext)
    assert.equal(allowed.kind, 'allow')
    assert.equal(nextCalls, 1)
    const duplicate = await preExecute(exec('send_message', h3.action.arguments, 'send-dup'), countedNext)
    assert.equal(duplicate.kind, 'deny')
    assert.match(duplicate.reason, /TEAM_WORKFLOW_HANDOFF_CONSUMED/)
    assert.equal(nextCalls, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('completed workflow allows one-shot approval for dangerous cleanup without changing completed status', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const h = createHarness(workspace, { approvalPolicy: 'ask' })
    await h.call('team_begin', { title: '完成后清理', request: '验证完成后仍能申请一次性审批。', change_type: 'new-feature' })
    await reachReleaseGate(h, workspace, 'post-complete')
    const ops = h.addChild('ops-done', 'ops', 'team-ops')
    h.emit('subagent/start', { parentSessionId: h.main.id, id: ops.id })
    h.emit('subagent/end', { parentSessionId: h.main.id, id: ops.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'local release checklist complete' }] })
    let status = await h.call('team_status', {})
    assert.equal(status.status, 'completed')
    assert.equal(status.active, false)

    const preExecute = h.listeners.get('tools/pre-execute')[0]
    let nextCalls = 0
    const next = async () => { nextCalls++; return { kind: 'allow' } }
    const exec = (command, callId) => ({ name: 'pwsh', callId, arguments: { command }, agent: h.main, signal: AbortSignal.timeout(10_000) })
    const blocked = await preExecute(exec('rm -rf build', 'post-rm-1'), next)
    assert.equal(blocked.kind, 'deny')
    assert.match(blocked.reason, /TEAM_HITL_APPROVAL_REQUIRED/)
    assert.equal(nextCalls, 0)
    status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
    const approvalId = status.pendingApprovals[0].id

    h.approvalOutcomes.push('allowed-once')
    const granted = await h.call('team_request_approval', { approval_id: approvalId })
    assert.equal(granted.approved, true)
    assert.equal(granted.status, 'completed')
    assert.equal(granted.pendingApprovals.length, 0)
    assert.match(granted.nextStep, /Workflow remains completed/)
    const allowed = await preExecute(exec('rm -rf build', 'post-rm-2'), next)
    assert.equal(allowed.kind, 'allow')
    assert.equal(nextCalls, 1)

    const blockedAgain = await preExecute(exec('rm -rf dist', 'post-rm-3'), next)
    assert.equal(blockedAgain.kind, 'deny')
    status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
    h.approvalOutcomes.push('rejected')
    const rejected = await h.call('team_request_approval', { approval_id: status.pendingApprovals[0].id })
    assert.equal(rejected.approved, false)
    assert.equal(rejected.status, 'completed')
    assert.equal(rejected.escalation, null)
    assert.equal(nextCalls, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('volatile hitl config is re-read on every pre-execute call so a settings save applies live', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-tools-test-'))
  try {
    const current = { value: 'off' }
    const h = createHarness(workspace, { config: { hitl: { get: () => current.value } }, approvalPolicy: 'never' })
    await h.call('team_begin', { title: 'volatile hitl', request: '配置热更新。', change_type: 'new-feature' })
    const preExecute = h.listeners.get('tools/pre-execute')[0]
    let nextCalls = 0
    const next = async () => { nextCalls++; return { kind: 'allow' } }
    const exec = (command, callId) => ({
      name: 'pwsh', callId, arguments: { command }, agent: h.main, signal: AbortSignal.timeout(10_000),
    })
    await reachReleaseGate(h, workspace, 'volatile')
    const allowed = await preExecute(exec('git push origin main', 'volatile-push'), next)
    assert.equal(allowed.kind, 'allow')
    assert.equal(nextCalls, 1)
    current.value = 'on'
    const blocked = await preExecute(exec('git push origin main', 'volatile-push-2'), next)
    assert.equal(blocked.kind, 'deny')
    assert.match(blocked.reason, /TEAM_HITL_APPROVAL_REQUIRED/)
    assert.equal(nextCalls, 1)
    const status = await h.call('team_status', {})
    assert.equal(status.pendingApprovals.length, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
