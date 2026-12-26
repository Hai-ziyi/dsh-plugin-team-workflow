/**
 * Live Phase 2 verification in an isolated base-only DSH profile.
 *
 * Requirements for the throwaway profile:
 *   - bundle: dsh-plugin-team-workflow (installed by link)
 *   - no @deepseek-ai/dsh-web-app or desktop host
 *   - run with patchFiles:
 *       test/fixtures/base-host-tools-overlay.yml
 *       test/fixtures/phase2-control-overlay.yml
 *
 * It exercises the real Host tool registry and subagent runtime:
 *   - the synthetic main Agent has the four named delegation tools, five gate
 *     tools, send_message and the team-workflow protocol prompt section;
 *   - every role delegation really spawns a child through the official tool,
 *     then is immediately interrupted. Its start event still proves the child
 *     preset, persona, model and isolated toolset;
 *   - synthetic completed completion events drive the long-state transitions:
 *     Architect -> Guardian(fail) -> Architect(send_message) -> Guardian(same
 *     child) -> Guardian(pass) -> Coder -> Guardian(fail) -> Coder ->
 *     Guardian(pass) -> Ops -> completed;
 *   - a second main Session exhausts three Guardian rounds and is escalated;
 *     after restarting with a confirmed local small bug, only Coder is allowed
 *     and the fast path completes without any Guardian review.
 *
 * No live role model is asked to produce verdict text: each real child is
 * cancelled after its start event, then a synthetic subagent/end event drives
 * the deterministic transition. This tests the wiring and gate logic without
 * depending on LLM wording or spending a full multi-turn conversation.
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const profileName = process.argv[2]
if (typeof profileName !== 'string' || profileName.trim() === '') {
  writeSync(2, 'usage: verify-phase2.mjs <temporary-profile-name>\n')
  process.exit(2)
}
assert.notEqual(profileName.toLowerCase(), 'desktop', 'refusing to run live verification in the desktop profile')
const installDir = process.env.DSH_INSTALL_DIR
if (typeof installDir !== 'string' || installDir === '') {
  writeSync(2, 'DSH_INSTALL_DIR is unavailable; run this with the DSH profile environment\n')
  process.exit(2)
}

const debug = process.env.TEAM_WF_VERIFY_DEBUG === '1'
const writeOut = text => writeSync(1, `${text}\n`)
const writeErr = text => writeSync(2, `${text}\n`)
const trace = text => { if (debug) writeErr(`[verify-phase2] ${text}`) }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    await wait(30)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

async function waitForStatus(call, main, predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await call('team_status', {}, main)
    if (predicate(last)) return last
    await wait(30)
  }
  throw new Error(`Timed out waiting for status ${label}; last=${JSON.stringify(last)?.slice(0, 2000)}`)
}

const TASK_MD = [
  '# TASK.md — Phase 2 验证任务',
  '',
  '## 1. 需求概述',
  '在隔离的示例项目中验证团队工作流的交接、审查回环和快慢路径。',
  '## 2. 技术选型',
  '复用 DSH 的 spawn-in-process 子代理与团队 gate 插件。',
  '## 3. 模块设计',
  '只改 gate 模块，不触碰外部系统。',
  '## 4. 任务拆分',
  '- P0 验证交接、Guardian 续接和循环上限。',
  '## 5. 验收标准',
  '1. 四个命名委派工具可用。',
  '2. Guardian fail 回到上游并复用同一子代理。',
  '3. 快路径不启动 Guardian。',
].join('\n')

const FAIL_REVIEW = {
  verdict: 'fail',
  issues: [{ section: '## 5. 验收标准', severity: 'major', comment: '第 2 条缺少回归测试证据。' }],
  summary: '请补充验收证据后再进入下一阶段。',
}
const PASS_REVIEW = { verdict: 'pass', issues: [], summary: '本轮验收标准均已满足。' }

const expectedModel = {
  architect: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  guardian: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  coder: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  ops: { provider: 'deepseek-official', model: 'deepseek-flash' },
}
const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
const readTools = ['glob', 'grep', 'read']
const writeTools = ['apply_patch', 'edit', 'write']
const expectedTools = {
  architect: [...readTools, ...writeTools].sort(),
  guardian: [...readTools, 'git_diff'].sort(),
  coder: [...readTools, ...writeTools, shell].sort(),
  ops: [...readTools, ...writeTools, shell].sort(),
}
const roleMarkers = {
  architect: 'Architect（方案架构师）',
  guardian: 'Guardian（独立审查者）',
  coder: 'Coder（实施工程师）',
  ops: 'Ops（发布运维）',
}

let booted
let fixture
const handles = []
let ctx
let scopeOf
let callSeq = 0
const starts = []
const ends = []
const summary = { ok: false, phase: 2, profile: profileName, checks: {}, namedTools: {}, workflow: {}, capAndFastPath: {} }

try {
  const { runProfile } = await import(pathToFileURL(join(installDir, 'lib', 'profile-boot.js')).href)
  const { loadLayeredEnv } = await import(pathToFileURL(join(installDir, '..', 'dsh-app-boot', 'lib', 'index.js')).href)
  const scopeModule = await import(pathToFileURL(join(installDir, '..', 'dsh-scope', 'lib', 'index.js')).href)
  scopeOf = scopeModule.scopeOf

  trace(`booting isolated profile ${profileName}`)
  booted = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: profileName,
    patchFiles: [
      join(packageRoot, 'test', 'fixtures', 'base-host-tools-overlay.yml'),
      join(packageRoot, 'test', 'fixtures', 'phase2-control-overlay.yml'),
    ],
    args: [],
  })
  ctx = booted.ctx
  trace('profile booted')

  fixture = mkdtempSync(join(tmpdir(), 'team-workflow-phase2-live-'))
  const workspace = fixture

  // Observe real lifecycle events from the shared Host service. The plugin's
  // own listeners were registered earlier, so state updates happen first.
  ctx.on('subagent/start', info => {
    const snapshot = { id: info.id, parentSessionId: info.parentSessionId, role: undefined, name: undefined, model: undefined, tools: undefined, assembly: undefined }
    try {
      const child = ctx.agents.get(info.id)
      if (child !== undefined) {
        snapshot.role = ctx.agentPresets.composedPreset(child.ctx)
        snapshot.name = ctx.subagents.namesOf(child).self
        snapshot.model = child.model.current()
        const scope = scopeOf(child.ctx)
        snapshot.tools = ctx.tools.getAll(scope).map(t => t.name).sort()
        snapshot.assembly = ctx.systemPrompt.assemble({ session: child.session, scope })
          .then(assembly => ({
            persona: assembly.sections.find(section => section.name === 'deployment:persona-prefix')?.text ?? '',
            toolNames: assembly.tools.map(t => t.name).sort(),
          }))
          .catch(error => ({ error: error instanceof Error ? error.message : String(error) }))
      }
    } catch (error) {
      snapshot.error = error instanceof Error ? error.message : String(error)
    }
    starts.push(snapshot)
  })
  ctx.on('subagent/end', info => { ends.push(info) })

  const callRaw = async (name, args, agent) => {
    const callId = `verify-p2-${++callSeq}-${randomUUID()}`
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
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
  const emitCompleted = (main, childId, text) => {
    ctx.emit('subagent/end', {
      parentSessionId: main.id,
      id: childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text }],
    })
  }

  const createMain = async () => {
    const handle = await ctx.agents.create({
      sessionId: `session-team-workflow-p2-${randomUUID()}`,
      meta: { cwd: workspace },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    handles.push(handle)
    return handle.agent
  }

  const resumeAction = async (main, action, expectedChildId, label) => {
    const startCount = starts.length
    const endCount = ends.length
    const result = await callRaw(action.tool, action.arguments, main)
    assert.equal(result.isError, false, `${label}: ${action.tool} failed: ${result.message}`)
    const started = await waitFor(() => starts.slice(startCount).find(item => item.id === expectedChildId), `${label}: start of re-used child`)
    assert.equal(started.id, expectedChildId, `${label}: send_message must reuse the same Session id`)
    await wait(250)
    if (ctx.agents.get(expectedChildId) !== undefined) {
      ctx.subagents.interrupt(expectedChildId, { kind: 'ancestor', agent: main })
    }
    const ended = await waitFor(() => ends.slice(endCount).find(item => item.id === expectedChildId), `${label}: end after interrupt`)
    assert.equal(ended.stopReason, 'aborted', `${label}: test child was expected to be interruptible`)
    return started
  }

  const spawnAction = async (main, action, label) => {
    const startCount = starts.length
    const endCount = ends.length
    const result = await callRaw(action.tool, action.arguments, main)
    assert.equal(result.isError, false, `${label}: ${action.tool} failed: ${result.message}`)
    assert.equal(result.value?.kind, 'activation', `${label}: expected activation result`)
    const started = await waitFor(() => starts.slice(startCount).find(item => item.parentSessionId === main.id && item.role === action.tool), `${label}: start event`)
    // Cancel immediately after the start snapshot. The role model is never
    // allowed to complete its first step in this deterministic verification.
    trace(`${label}: start id=${started.id}; live=${ctx.agents.get(started.id) !== undefined}; waiting briefly before interrupt`)
    await wait(250)
    trace(`${label}: interrupting; live=${ctx.agents.get(started.id) !== undefined}`)
    if (ctx.agents.get(started.id) !== undefined) {
      ctx.subagents.interrupt(started.id, { kind: 'ancestor', agent: main })
    }
    const ended = await waitFor(() => ends.slice(endCount).find(item => item.id === started.id), `${label}: child end`)
    trace(`${label}: end stopReason=${ended.stopReason}`)
    assert.equal(ended.stopReason, 'aborted', `${label}: test child was expected to be interruptible`)
    assert.equal(started.name, action.arguments.name, `${label}: child name`)
    assert.equal(started.error, undefined, `${label}: start snapshot error: ${started.error}`)
    assert.deepEqual(started.model, expectedModel[action.tool], `${label}: child model route`)
    assert.deepEqual(started.tools, expectedTools[action.tool], `${label}: child tool set`)
    const assembly = await started.assembly
    assert.equal(assembly.error, undefined, `${label}: child prompt assembly error: ${assembly.error}`)
    assert.ok(assembly.persona.includes(roleMarkers[action.tool]), `${label}: child persona marker`)
    assert.deepEqual(assembly.toolNames, expectedTools[action.tool], `${label}: assembled child tools`)
    return started
  }

  // -------------------------------------------------------------------------
  // Main Session 1: real spawns for all four roles, full slow loop, Guardian
  // continuation via send_message, real tool-registry calls, and persistence.
  // -------------------------------------------------------------------------
  trace('creating main agent 1')
  const main1 = await createMain()
  const main1Scope = scopeOf(main1.ctx)
  const main1Tools = ctx.tools.getAll(main1Scope).map(t => t.name).sort()
  for (const name of ['architect', 'guardian', 'coder', 'ops', 'team_begin', 'team_status', 'team_handoff', 'team_record_review', 'team_escalate', 'send_message', 'list_agents', 'wait_agent']) {
    assert.ok(main1Tools.includes(name), `main Agent is missing tool ${name}`)
  }
  const protocolSection = (await ctx.systemPrompt.assemble({ session: main1.session, scope: main1Scope }))
    .sections.find(section => section.name === 'team-workflow:protocol')
  assert.ok(protocolSection, 'main Agent protocol system prompt section is missing')
  assert.ok(protocolSection.text.includes('team_handoff'))
  assert.ok(protocolSection.text.includes('最多 3 轮'))
  assert.ok(protocolSection.text.includes('快路径'))
  summary.checks.mainToolsAndProtocol = { tools: main1Tools, protocolChars: protocolSection.text.length }
  trace('main1 tools and protocol verified')

  const begin1 = await call('team_begin', {
    title: 'Phase 2 慢路径验证',
    request: '请完成一个完整方案、实施、双循环审查和发布准备的演示任务。',
    change_type: 'new-feature',
    background: '隔离验证：不要访问外部网络，不要对外发布。',
  }, main1)
  assert.equal(begin1.ok, true)
  assert.equal(begin1.mode, 'slow')
  assert.equal(begin1.nextRole, 'architect')
  assert.equal(begin1.round, 1)
  assert.ok(existsSync(begin1.stateFile), 'workflow state file was not persisted')
  summary.checks.slowBegin = begin1

  // Round 1: Architect.
  const h1 = await call('team_handoff', {}, main1)
  assert.equal(h1.role, 'architect')
  assert.equal(h1.action.tool, 'architect')
  assert.equal(h1.action.arguments.name, 'team-architect')
  assert.match(h1.action.arguments.prompt, /TASK\.md 尚不存在/)
  assert.match(h1.action.arguments.prompt, /尚无 Guardian 结论/)
  const archChild = await spawnAction(main1, h1.action, 'architect round 1 spawn')
  assert.equal(archChild.role, 'architect')
  summary.namedTools.architect = { tool: 'architect', name: archChild.name, role: archChild.role, model: archChild.model, tools: archChild.tools }
  // Aborted real run leaves the gate at Architect; a completed event (as if
  // the real Architect had finished) opens Guardian.
  let status1 = await call('team_status', {}, main1)
  assert.equal(status1.nextRole, 'architect', 'aborted Architect must not advance the gate')
  assert.match(status1.lastError, /stopReason=aborted/)
  emitCompleted(main1, archChild.id, 'Architect 已完成 TASK.md。')
  status1 = await waitForStatus(call, main1, s => s.nextRole === 'guardian', 'Guardian gate after Architect completion')
  assert.equal(status1.round, 1)
  writeFileSync(join(workspace, 'TASK.md'), TASK_MD, 'utf8')
  trace('architect spawn snapshot + gate transition verified')

  // Round 1: Guardian (new child). The real spawn is interrupted; a synthetic
  // completed end carries the structured fail verdict to the live hook.
  const h2 = await call('team_handoff', {}, main1)
  assert.equal(h2.role, 'guardian')
  assert.equal(h2.action.tool, 'guardian')
  assert.equal(h2.action.arguments.name, 'team-guardian')
  assert.match(h2.action.arguments.prompt, /Phase 2 验证任务/)
  assert.match(h2.action.arguments.prompt, /--- BEGIN TASK\.md ---/)
  const guardChild = await spawnAction(main1, h2.action, 'guardian round 1 spawn')
  assert.equal(guardChild.role, 'guardian')
  summary.namedTools.guardian = { tool: 'guardian', name: guardChild.name, role: guardChild.role, model: guardChild.model, tools: guardChild.tools }
  emitCompleted(main1, guardChild.id, '```json\n' + JSON.stringify(FAIL_REVIEW) + '\n```')
  status1 = await waitForStatus(call, main1, s => s.nextRole === 'architect' && s.round === 2, 'Architect after Guardian fail')
  assert.equal(status1.phase, 'plan')
  assert.equal(status1.lastReview.verdict, 'fail')
  assert.equal(status1.lastReview.issueCount ?? status1.lastReview.issues.length, 1)
  assert.equal(status1.reviewCount, 1)
  trace('guardian fail loop verified')

  // Round 2: upstream Architect receives an explicit handoff through the SAME
  // child name, with the fail verdict. The real send_message cold-resumes the
  // previous Session id (no new spawn).
  const h3 = await call('team_handoff', {}, main1)
  assert.equal(h3.role, 'architect')
  assert.equal(h3.action.tool, 'send_message')
  assert.equal(h3.action.arguments.agent, archChild.name)
  assert.equal(h3.childReused, true)
  assert.equal(h3.round, 2)
  assert.match(h3.action.arguments.message, /"verdict": "fail"/)
  assert.match(h3.action.arguments.message, /第 2 条缺少回归测试证据/)
  assert.match(h3.action.arguments.message, /--- BEGIN TASK\.md ---/)
  const resumedArch = await resumeAction(main1, h3.action, archChild.id, 'Architect round 2 reuse')
  assert.equal(resumedArch.role, 'architect')
  emitCompleted(main1, archChild.id, 'Architect 已按 fail issues 修订 TASK.md。')
  status1 = await waitForStatus(call, main1, s => s.nextRole === 'guardian' && s.round === 2, 'Guardian after round-2 Architect')

  // Guardian round 2 is a continuation of the SAME child. This is the core
  // "resident reuse" check: action uses send_message, and the live start event
  // carries the exact same Session id.
  const h4 = await call('team_handoff', {}, main1)
  assert.equal(h4.role, 'guardian')
  assert.equal(h4.action.tool, 'send_message')
  assert.equal(h4.action.arguments.agent, guardChild.name)
  assert.equal(h4.childReused, true)
  assert.equal(h4.round, 2)
  assert.equal(starts.filter(item => item.parentSessionId === main1.id && item.role === 'guardian').length, 1, 'Guardian child must have been spawned exactly once')
  await resumeAction(main1, h4.action, guardChild.id, 'Guardian round 2 reuse')
  const guardianStartEventsAfterReuse = starts.filter(item => item.parentSessionId === main1.id && item.role === 'guardian').length
  const distinctGuardianIdsAfterReuse = new Set(starts
    .filter(item => item.parentSessionId === main1.id && item.role === 'guardian')
    .map(item => item.id))
  assert.equal(distinctGuardianIdsAfterReuse.size, 1, 'Guardian continuation must not spawn a second child')
  emitCompleted(main1, guardChild.id, JSON.stringify(PASS_REVIEW))
  status1 = await waitForStatus(call, main1, s => s.phase === 'implementation' && s.nextRole === 'coder', 'implementation gate after plan pass')
  assert.equal(status1.round, 1)
  assert.equal(status1.reviewCount, 2)
  summary.workflow.guardianReuse = {
    firstSessionId: guardChild.id,
    round2Action: h4.action.tool,
    round2Target: h4.action.arguments.agent,
    guardianStartEvents: guardianStartEventsAfterReuse,
    distinctGuardianSessionIds: [...distinctGuardianIdsAfterReuse],
  }
  trace('guardian reuse verified')

  // Implementation loop: Coder real spawn for round 1, real interruption, then
  // completed event; Guardian review is a continuation of the same child.
  const h5 = await call('team_handoff', {}, main1)
  assert.equal(h5.role, 'coder')
  assert.equal(h5.action.tool, 'coder')
  assert.equal(h5.action.arguments.name, 'team-coder')
  const coderChild = await spawnAction(main1, h5.action, 'coder implementation spawn')
  assert.equal(coderChild.role, 'coder')
  summary.namedTools.coder = { tool: 'coder', name: coderChild.name, role: coderChild.role, model: coderChild.model, tools: coderChild.tools }
  emitCompleted(main1, coderChild.id, 'Coder 已完成实施并运行相关测试。')
  status1 = await waitForStatus(call, main1, s => s.phase === 'implementation' && s.nextRole === 'guardian', 'Guardian after Coder implementation')

  const h6 = await call('team_handoff', {}, main1)
  assert.equal(h6.role, 'guardian')
  assert.equal(h6.action.tool, 'send_message')
  assert.equal(h6.action.arguments.agent, guardChild.name)
  assert.equal(h6.round, 1)
  assert.equal(h6.phase, 'implementation')
  await resumeAction(main1, h6.action, guardChild.id, 'Guardian implementation review reuse')
  emitCompleted(main1, guardChild.id, JSON.stringify(FAIL_REVIEW))
  status1 = await waitForStatus(call, main1, s => s.nextRole === 'coder' && s.round === 2 && s.phase === 'implementation', 'Coder after implementation review fail')
  assert.equal(status1.lastReview.phase, 'implementation')

  const h7 = await call('team_handoff', {}, main1)
  assert.equal(h7.role, 'coder')
  assert.equal(h7.action.tool, 'send_message')
  assert.equal(h7.action.arguments.agent, coderChild.name)
  assert.equal(h7.round, 2)
  assert.equal(h7.childReused, true)
  assert.match(h7.action.arguments.message, /"verdict": "fail"/)
  // Continue from the completed event; the interrupted-send path was already
  // proven above for Architect and Guardian.
  emitCompleted(main1, coderChild.id, 'Coder 已按终审 issues 修复。')
  status1 = await waitForStatus(call, main1, s => s.nextRole === 'guardian' && s.phase === 'implementation' && s.round === 2, 'Guardian after round-2 Coder')

  const h8 = await call('team_handoff', {}, main1)
  assert.equal(h8.role, 'guardian')
  assert.equal(h8.action.tool, 'send_message')
  assert.equal(h8.action.arguments.agent, guardChild.name)
  assert.equal(h8.round, 2)
  emitCompleted(main1, guardChild.id, JSON.stringify(PASS_REVIEW))
  status1 = await waitForStatus(call, main1, s => s.phase === 'release' && s.nextRole === 'ops', 'release gate after final review pass')
  assert.equal(status1.reviewCount, 4)
  assert.equal(new Set(starts
    .filter(item => item.parentSessionId === main1.id && item.role === 'guardian')
    .map(item => item.id)).size, 1, 'Guardian remained the same child through both loops')

  const h9 = await call('team_handoff', {}, main1)
  assert.equal(h9.role, 'ops')
  assert.equal(h9.action.tool, 'ops')
  assert.equal(h9.action.arguments.name, 'team-ops')
  assert.match(h9.action.arguments.prompt, /"verdict": "pass"/)
  const opsChild = await spawnAction(main1, h9.action, 'ops release preparation spawn')
  assert.equal(opsChild.role, 'ops')
  summary.namedTools.ops = { tool: 'ops', name: opsChild.name, role: opsChild.role, model: opsChild.model, tools: opsChild.tools }
  emitCompleted(main1, opsChild.id, 'Ops 发布清单已生成；未执行任何对外发布动作。')
  status1 = await waitForStatus(call, main1, s => s.status === 'completed' && s.phase === 'done', 'completed after Ops')
  assert.equal(status1.nextRole, null)
  const blockedAfterComplete = await callRaw('team_handoff', {}, main1)
  assert.equal(blockedAfterComplete.isError, true)
  assert.match(blockedAfterComplete.message, /gate is closed/)
  summary.workflow.slow = {
    finalStatus: status1.status,
    finalPhase: status1.phase,
    roundsReviewed: status1.reviewCount,
    children: status1.children,
    finalLastReview: status1.lastReview.verdict,
  }
  trace('slow double loop completed')

  // -------------------------------------------------------------------------
  // Main Session 2: force three failing plan rounds (auto escalation), then
  // restart and verify a confirmed local small bug takes the fast path only.
  // -------------------------------------------------------------------------
  trace('creating main agent 2 for cap and fast path')
  const main2 = await createMain()
  await call('team_begin', {
    title: 'Phase 2 上限与快路径验证',
    request: '先验证三轮上限，再验证一个确定的本地小 bug。',
    change_type: 'new-feature',
  }, main2)
  const capHandoff = await call('team_handoff', {}, main2)
  assert.equal(capHandoff.role, 'architect')
  const capArch = await spawnAction(main2, capHandoff.action, 'cap-test architect spawn')
  emitCompleted(main2, capArch.id, 'Architect TASK.md ready')
  let status2 = await waitForStatus(call, main2, s => s.nextRole === 'guardian' && s.round === 1, 'cap test first Guardian gate')
  for (let round = 1; round <= 3; round++) {
    assert.equal(status2.phase, 'plan')
    assert.equal(status2.round, round)
    assert.equal(status2.nextRole, 'guardian')
    const review = await call('team_record_review', FAIL_REVIEW, main2)
    if (round < 3) {
      assert.equal(review.status, 'active')
      assert.equal(review.nextRole, 'architect')
      assert.equal(review.round, round + 1)
      emitCompleted(main2, capArch.id, `Architect round ${round} revision done`)
      status2 = await waitForStatus(call, main2, s => s.nextRole === 'guardian' && s.round === round + 1, `cap test Guardian gate after round ${round}`)
    } else {
      assert.equal(review.status, 'escalated')
      assert.equal(review.nextRole, null)
      assert.equal(review.escalation.reason, 'max_rounds')
      status2 = review
    }
  }
  assert.equal(status2.status, 'escalated')
  assert.equal(status2.phase, 'escalated')
  assert.equal(status2.nextRole, null)
  assert.equal(status2.reviewCount, 3)
  const blockedAfterCap = await callRaw('team_handoff', {}, main2)
  assert.equal(blockedAfterCap.isError, true)
  assert.match(blockedAfterCap.message, /gate is closed/)
  summary.capAndFastPath.maxRounds = { status: status2.status, reviews: status2.reviewCount, escalation: status2.escalation }
  trace('max-round escalation verified')

  // Restart the same Session with a confirmed local small bug. Triage must
  // pick fast path; architect/guardian handoffs are rejected and only Coder
  // is ever spawned for this workflow.
  const startsBeforeFast = starts.length
  const fastBegin = await call('team_begin', {
    title: '快路径：修复确定的本地小 bug',
    request: '修复固定输入下的本地 off-by-one，仅改单文件并补回归测试。',
    change_type: 'small-bug',
    confirmed_small_bug: true,
    local_only: true,
    background: '根因已确认，无外部影响。',
  }, main2)
  assert.equal(fastBegin.mode, 'fast')
  assert.equal(fastBegin.phase, 'fast-fix')
  assert.equal(fastBegin.nextRole, 'coder')
  assert.equal(fastBegin.roundLimit, 3)
  assert.match(fastBegin.decision, /快路径/)
  const blockedArch = await callRaw('team_handoff', { role: 'architect' }, main2)
  assert.equal(blockedArch.isError, true)
  assert.match(blockedArch.message, /Gate blocked architect/)
  const blockedGuardian = await callRaw('team_handoff', { role: 'guardian' }, main2)
  assert.equal(blockedGuardian.isError, true)
  assert.match(blockedGuardian.message, /Gate blocked guardian/)
  const fastHandoff = await call('team_handoff', {}, main2)
  assert.equal(fastHandoff.role, 'coder')
  assert.equal(fastHandoff.action.tool, 'coder')
  assert.equal(fastHandoff.action.arguments.name, 'team-coder')
  assert.match(fastHandoff.action.arguments.prompt, /快路径/)
  const fastCoder = await spawnAction(main2, fastHandoff.action, 'fast-path coder spawn')
  assert.equal(fastCoder.role, 'coder')
  emitCompleted(main2, fastCoder.id, '小 bug 已修复，回归测试通过。')
  const fastDone = await waitForStatus(call, main2, s => s.status === 'completed' && s.phase === 'done', 'fast path completion')
  assert.equal(fastDone.nextRole, null)
  assert.equal(fastDone.reviewCount, 0)
  assert.equal(fastDone.lastReview, null)
  assert.deepEqual(fastDone.children.map(child => child.role), ['coder'])
  const fastStarts = starts.slice(startsBeforeFast).filter(item => item.parentSessionId === main2.id)
  assert.deepEqual(fastStarts.map(item => item.role), ['coder'], 'fast path must not spawn Architect or Guardian')
  const blockedFastAfter = await callRaw('team_handoff', {}, main2)
  assert.equal(blockedFastAfter.isError, true)
  assert.match(blockedFastAfter.message, /gate is closed/)
  summary.capAndFastPath.fastPath = {
    mode: fastBegin.mode,
    nextRole: fastBegin.nextRole,
    decision: fastBegin.decision,
    spawnedRoles: fastStarts.map(item => item.role),
    reviewCount: fastDone.reviewCount,
    status: fastDone.status,
  }
  trace('fast path verified')

  // The state file is the durable record behind these tool calls. Confirm the
  // final files exist on disk and contain the expected terminal statuses.
  const stateFile1 = (await call('team_status', {}, main1)).stateFile
  const stateFile2 = (await call('team_status', {}, main2)).stateFile
  const persisted1 = JSON.parse(readFileSync(stateFile1, 'utf8'))
  const persisted2 = JSON.parse(readFileSync(stateFile2, 'utf8'))
  assert.equal(persisted1.status, 'completed')
  assert.equal(persisted1.phase, 'done')
  assert.equal(persisted1.children.filter(child => child.role === 'guardian').length, 1)
  assert.equal(persisted2.mode, 'fast')
  assert.equal(persisted2.status, 'completed')
  assert.equal(persisted2.reviews.length, 0)
  summary.checks.persistedState = {
    slow: { file: stateFile1, status: persisted1.status, guardianSpawns: persisted1.children.filter(child => child.role === 'guardian').length, reviews: persisted1.reviews.length },
    fast: { file: stateFile2, status: persisted2.status, mode: persisted2.mode, reviews: persisted2.reviews.length },
  }

  summary.ok = true
  summary.startedAt = persisted1.createdAt
  writeOut(JSON.stringify(summary, null, 2))
} catch (error) {
  writeErr(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
} finally {
  for (const handle of handles) {
    try { await handle.dispose() } catch {}
  }
  if (booted !== undefined) {
    try { await booted.shutdown.shutdown(process.exitCode ?? 0) } catch {}
  }
  if (fixture !== undefined) {
    try { rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
    catch (error) { writeErr(`[verify-phase2] note: temp workspace remains at ${fixture}: ${error.message}`) }
  }
  process.exit(process.exitCode ?? 0)
}
