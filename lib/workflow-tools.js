/**
 * Model-facing gate tools and event wiring for the orchestrating Agent.
 *
 * The four official `dsh-tool-subagent` instances declared in the bundle patch
 * do the actual spawning. This plugin supplies the deterministic gate around
 * them: triage, handoff preparation, round accounting, automatic Guardian
 * verdict capture from `subagent/end`, escalation, and the orchestrator-only
 * system-prompt protocol.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import z from '@deepseek-ai/schemastery'

import {
  CHANGE_TYPES,
  TEAM_ROLE_IDS,
  TeamWorkflowError,
  actionTargetName,
  assertHandoffAllowed,
  buildAutoTaskDelta,
  buildDelegationAction,
  buildFastTaskBrief,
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
                  
                      
                     
                  
                     
} from './workflow-core.js'
import { loadWorkflowState, saveWorkflowState, workflowStatePath } from './workflow-store.js'
import {
  CONSENSUS_CATEGORIES,
  addTeamMemory,
  bootstrapTeamMemory,
  buildMemoryDynamicContext,
  buildMemoryStaticSection,
  loadTeamMemory,
  readTeamMemory,
  recordUserDecision,
                         
} from './team-memory.js'
import {
  classifyProtectedVcsAction,
  classifyShellCommand,
  consumeApprovalGrant,
  openApprovalGrants,
  pendingApprovalActions,
  readApprovalActions,
  recordPendingApproval,
  setApprovalOutcome,
} from './team-approval.js'

/** Cordis plugin name for the gate subpath. */
export const name = 'team-workflow-gates'

/** Host services needed for tools, events, session lookup and role detection. */
export const inject = ['tools', 'agents', 'subagents', 'agentPresets', 'systemPrompt', 'approval', 'userQuestions']         

export const PROTOCOL_SECTION_NAME = 'team-workflow:protocol'
export const PROTOCOL_ORDER = 2900
export const MEMORY_SECTION_NAME = 'team-workflow:memory-slice'
export const MEMORY_SLICE_ORDER = 50
export const MEMORY_CONTEXT_NAME = 'team-workflow:memory-context'
export const MEMORY_CONTEXT_ORDER = 60

export const HITL_MODES = ['on', 'off', 'auto']         
                                                
                                          
                                                
 

/**
 * Schemastery Config schema. `.volatile()` is what makes `hitl` editable live
 * through the Host settings form (`team-workflow-tools` namespace) and visible
 * in the Plugins row configuration UI; Cordis validates the raw row config
 * against this schema before `apply` runs.
 */
export const Config = z.object({
  hitl: z.union(['on', 'off', 'auto']         )
    .default('on')
    .description('HITL approval strength: on = always block and ask; off = trust and pass; auto = pass when approval policy is never, ask when ask.')
    .volatile(),
})

function normalizeHitlMode(config                                     )           {
  if (config === undefined || config === null) return 'on'
  const configured = config.hitl
  const raw = configured !== null && typeof configured === 'object' && typeof configured.get === 'function' ? configured.get() : configured
  const hitl = raw ?? 'on'
  if (typeof hitl !== 'string' || !(HITL_MODES                     ).includes(hitl)) {
    throw new TypeError('team-workflow-tools: hitl must be one of "on", "off", "auto"')
  }
  return hitl            
}

const ROLE_SET                      = new Set(TEAM_ROLE_IDS)
const ESCALATION_REASONS = ['cannot_fix', 'needs_user', 'other']         

function sha256Text(text        )         {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

                    
                              
                      
                          
 

                          
                       
                              
                                              
                    
                                            
                                                                                                  
   
                                                          
 

                           
                   
                                              
                                      
   
                                                                   
                       
                                                                            
                           
   
                                                                         
                          
                                                                                                                                                                        
                                                                                                                                                                         
   
                      
                                                                                             
                                                          
                                                           
   
                                                                                                                                                                                      
                                                               
                                                      
                                                  
 

const OBJECT_OUTPUT_SCHEMA                          = { type: 'object' }
const EMPTY_PARAMETERS                          = { type: 'object', properties: {}, additionalProperties: false }

export const PROTOCOL_TEXT = [
  '## 团队工作流编排（dsh-plugin-team-workflow，阶段 4）',
  '',
  '你是团队工作流的编排中枢。仅在需要设计、修改代码、修复 bug 或发布的任务中启用这套流程；普通问答直接回答，不要调用。',
  '',
  '可用工具：',
  '- 委派：architect（方案）、guardian（只读审查）、coder（实施）、ops（发布准备）。子代理看不到本会话历史，所以每次交接都必须先调用 team_handoff 生成提示词，再原样使用它返回的 action；禁止手写省略背景的提示词，禁止跳过 gate。',
  '- gate：team_begin、team_status、team_handoff、team_record_review、team_escalate、team_ask_user、team_request_approval。',
  '- 团队记忆：team_read_memory、team_add_memory。项目记忆 / 工作流状态 / 团队共识由插件持久化到工作区 .dsh/team-workflow/；静态团队共识在 system prompt，动态项目记忆/工作流状态在 runtime context，新会话自动恢复。',
  '',
  '启动与分流（每个需要执行的任务先调用 team_begin）：',
  '1. team_begin({ title, request, change_type, confirmed_small_bug, local_only, background })。',
  '2. 只有 change_type="small-bug" 且你已确认它是确定的本地小 bug（confirmed_small_bug=true、local_only=true）时，才走快路径：直接委派 coder 修复，跳过 architect/guardian 完整流程。不得把新需求、不确定问题或会影响外部的改动放进快路径。其它情况走慢路径：Architect → Guardian 审查方案 → Coder → Guardian 终审 → Ops，两段循环。',
  '',
  '每次委派：',
  '1. 先看 team_status 或 team_begin 返回的 nextRole、status 和 pendingApprovals。',
  '2. 默认调用 team_handoff({ dispatch: true })（role 可省略，默认使用当前 gate 允许的 nextRole）。它会校验 gate、注入 TASK.md 全文/增量、上一步 Guardian 的结构化结论和背景，并在插件内部执行委派，只返回紧凑的 dispatch 结果；完整 prompt 不会进入主 Agent 上下文。',
  '3. 如果 team_handoff 返回的是 action（dispatch=false 或兼容调用），必须原样调用 action.tool，传入 action.arguments，不改写 prompt、name 或目标。如果 action.tool 是 send_message，说明该角色已有子代理，必须把续接消息送回同一个子代理。Guardian 所有轮次都复用同一子代理，绝不可再次调用 guardian 另起一个。',
  '4. 子代理完成后等待完成通知；gate 会自动记录结果并更新状态。然后再次调用 team_handoff 获取下一步。',
  '',
  '循环与停止：',
  '- 方案阶段和实施阶段各自最多 3 轮。Guardian 判 fail 时自动回上游：方案阶段回 architect，实施阶段回 coder，并进入该阶段下一轮。达到 3 轮仍 fail 时状态变为 escalated、nextRole=null，team_handoff 会拒绝继续；此时停止并向用户报告未解决 issues，不得继续尝试。',
  '- Guardian 的 verdict=pass 才进入下一阶段：方案 pass → coder；终审 pass → ops。Ops 完成本地清单后流程 completed。',
  '- 若确属真修不动，调用 team_escalate 并停止上报。若只是需要用户拍板（真歧义），必须调用 team_ask_user 向用户提问并等待回答，不要自行替用户决定，也不要让子代理猜；它会调用真实的 userQuestions.ask，回答会自动沉淀为“用户拍板”记忆。',
  '- 不要只读 TASK.md 后自己替代执行角色；不要伪造 Guardian 的 pass。Guardian 的 JSON 通常会自动捕获；只有状态里 lastError 提示解析失败时，才由你核对原文并调用 team_record_review 补录。',
  '- 快路径完成后直接向用户报告 coder 的修复与测试证据；整个过程不需要调用 architect 或 guardian。',
  '',
  '硬性人机节点（阶段 3）：',
  '- 对外发布（git push、Release、上传、部署、npm publish 等）和危险操作（递归删除、git reset --hard、Drop Table、远程 SSH、HTTP 写请求等）由 tools/pre-execute 硬拦截：Ops 或 Coder 的 shell 命令会在执行前被拒绝，并生成 pendingApprovals。被拦截的命令没有执行。',
  '- 看到 team_status.pendingApprovals 非空时，先调用 team_request_approval({ approval_id })。该工具会在主 Agent 当前回合调用真实的 approval.request；用户未给出 allowed-once 前，team_handoff 会拒绝继续，原命令也不会执行。批准后再次 team_handoff：prompt 会附上批准的精确命令，必须让同一角色原样重试；一次性授权用后即消费。用户拒绝则 workflow escalated。',
  '- approval 被回答为 cancelled/unavailable 时仍未批准，可重新请求；approval policy=never 时会被确定性拒绝，不要绕过。',
  '- 真歧义用 team_ask_user（阻塞式 ask），返回前不继续做决定；不要用 Ops 人设的软确认替代上述硬节点。',
  '- 记忆沉淀是自动的：团队启动会固化项目背景/技术栈/目录结构与默认共识；方案通过、终审通过、用户拍板、发布流程完成时由插件事件自动写入带时间戳、去重并 compaction 的项目记忆与工作流快照；无需你手工写“记住”。需要人工补充共识或事实时用 team_add_memory（绝不写令牌值，只写位置引用）。',
  '- 角色记忆按作用域注入：稳定的团队共识进入静态 system prompt section；项目记忆与工作流状态进入 `systemPrompt.context` 动态上下文（Architect=项目记忆+全部共识；Guardian=审查标准+上次结论；Coder=实施约定+TASK.md 状态；Ops=发布规范+令牌位置约定）。子代理看不到本会话历史，仍然只使用传给它的静态/动态记忆和 team_handoff 内容。',
].join('\n')

function logProblem(ctx                 , label        , error         )       {
  const text = error instanceof Error ? error.stack ?? error.message : String(error)
  try {
    if (ctx.logger?.warn !== undefined) ctx.logger.warn(`[team-workflow] ${label}: ${text}`)
    else process.stderr.write(`[team-workflow] ${label}: ${text}\n`)
  } catch {
    // Logging must never break subagent runtime dispatch.
  }
}

function workspaceOf(agent     )         {
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') return cwd
  return process.cwd()
}

function requireAgent(exec          )      {
  if (exec.agent === undefined) throw new TeamWorkflowError('This team-workflow tool requires an active Agent session.', 'AGENT_REQUIRED')
  return exec.agent
}

function asRecord(args         , toolName        )                          {
  if (args === undefined || args === null) return {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new TeamWorkflowError(`${toolName}: arguments must be an object.`, 'INVALID_ARGS')
  }
  return args                           
}

function requiredString(raw                         , field        , toolName        )         {
  const value = raw[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TeamWorkflowError(`${toolName}: ${field} must be a non-empty string.`, 'INVALID_ARGS')
  }
  return value.trim()
}

function optionalString(raw                         , field        , toolName        )                     {
  const value = raw[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new TeamWorkflowError(`${toolName}: ${field} must be a string when supplied.`, 'INVALID_ARGS')
  return value
}

function optionalBoolean(raw                         , field        , toolName        )                      {
  const value = raw[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new TeamWorkflowError(`${toolName}: ${field} must be a boolean when supplied.`, 'INVALID_ARGS')
  return value
}

function readStateOrThrow(agent     )                {
  const state = loadWorkflowState(workspaceOf(agent), agent.id)
  if (state === undefined) {
    throw new TeamWorkflowError('No team workflow exists for this Session. Call team_begin first.', 'NO_ACTIVE_WORKFLOW')
  }
  return state
}

function stateFileFor(agent     , state               )         {
  return workflowStatePath(workspaceOf(agent), agent?.id ?? state.mainSessionId)
}

function nextStepFor(state               )         {
  if (state.status === 'active' && state.nextRole !== null) {
    return `Call team_handoff (role may be omitted; gate nextRole=${state.nextRole}) and use its action exactly.`
  }
  if (state.status === 'completed') return 'Workflow completed. Report the completed result to the user; do not delegate further.'
  if (state.status === 'escalated') return `Workflow escalated (${state.escalation?.reason ?? 'unknown'}). Stop and report it to the user; do not delegate further.`
  return 'Inspect team_status.'
}

function approvalStateFor(agent     ) {
  const workspace = workspaceOf(agent)
  const actions = readApprovalActions(workspace).filter(action => action.mainSessionId === agent.id)
  return {
    pendingApprovals: actions.filter(action => action.status === 'pending'),
    approvedGrants: actions.filter(action => action.status === 'approved'),
    recentApprovalActions: actions.slice(-8),
  }
}

function compactWorkflowSummary(summary                                      ) {
  const compact      = { ...summary }
  const clip = (text         , max        ) => {
    if (typeof text !== 'string') return { text: '', truncated: false, chars: 0 }
    return { text: text.length > max ? `${text.slice(0, max)}…` : text, truncated: text.length > max, chars: text.length }
  }
  if (compact.lastCompletion !== null && compact.lastCompletion !== undefined) {
    const clipped = clip(compact.lastCompletion.summary, 600)
    compact.lastCompletion = { ...compact.lastCompletion, summary: clipped.text, summaryTruncated: clipped.truncated, summaryChars: clipped.chars }
  }
  if (compact.lastReview !== null && compact.lastReview !== undefined) {
    const clipped = clip(compact.lastReview.summary, 1200)
    compact.lastReview = { ...compact.lastReview, summary: clipped.text, summaryTruncated: clipped.truncated, summaryChars: clipped.chars }
  }
  return compact
}

function statusPayload(state               , agent     ) {
  const approvals = approvalStateFor(agent)
  return {
    ok: true,
    active: state.status === 'active',
    stateFile: stateFileFor(agent, state),
    ...compactWorkflowSummary(summarizeWorkflow(state)),
    ...approvals,
    nextStep: approvals.pendingApprovals.length > 0
      ? `Approval required before continuing. Call team_request_approval with approval_id="${approvals.pendingApprovals[0] .id}". The blocked action has not executed.`
      : nextStepFor(state),
  }
}

function shellCommandOf(exec     )                     {
  const name = exec?.name
  if (name !== 'pwsh' && name !== 'bash') return undefined
  const args = exec?.arguments
  if (typeof args === 'string') {
    try {
      const parsed          = JSON.parse(args)
      return parsed !== null && typeof parsed === 'object' && typeof (parsed                         ).command === 'string'
        ? (parsed                       ).command
        : undefined
    } catch {
      return undefined
    }
  }
  return args !== null && typeof args === 'object' && typeof (args                         ).command === 'string'
    ? (args                       ).command
    : undefined
}

function roleOfAgent(ctx                 , agent     )                              {
  const composed = ctx.agentPresets.composedPreset(agent.ctx)
  return typeof composed === 'string' && ROLE_SET.has(composed) ? composed               : 'orchestrator'
}

function rootMainOf(ctx                 , agent     )      {
  try {
    return ctx.subagents.rootOf(agent)
  } catch {
    return agent
  }
}

function approvedPromptContext(workspace        , mainSessionId        )         {
  const grants = openApprovalGrants(workspace, mainSessionId)
  if (grants.length === 0) return ''
  return [
    '## 已获用户一次性批准的动作',
    '以下精确命令已由主 Agent 通过 approval.request 获得 allowed-once 授权；请按你的角色职责原样重试该命令一次，不得修改命令或扩大范围。授权用后即消费。',
    ...grants.map(action => `- ${action.label}；工具 ${action.toolName}；命令：\n${action.command}`),
  ].join('\n')
}

function renderJson(_args         , value         ) {
  return [{ type: 'text'         , text: JSON.stringify(value, null, 2) }]
}

function tool(name        , description        , parameters                         , execute                           )                 {
  return {
    name,
    description,
    parameters,
    output: { schema: OBJECT_OUTPUT_SCHEMA, render: renderJson },
    execute,
  }
}

function buildGateTools(ctx                 , getHitl                )                   {
  const begin = tool(
    'team_begin',
    'Start (or restart) a team-workflow gate for the current user task. Classifies a confirmed, local-only small bug as fast path (Coder only) and all new, uncertain or external-impact work as slow path (Architect → Guardian → Coder → Guardian → Ops). State is persisted under the workspace .dsh/team-workflow directory.',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Short task title.' },
        request: { type: 'string', description: 'The complete user request, verbatim if possible.' },
        change_type: { type: 'string', enum: [...CHANGE_TYPES], description: 'Classification chosen by the orchestrator. Use uncertain when evidence is not enough.' },
        confirmed_small_bug: { type: 'boolean', description: 'True only when the root cause is confirmed and the fix is a small local bug fix.' },
        local_only: { type: 'boolean', description: 'True only when the change has no external impact and needs no release/external action.' },
        background: { type: 'string', description: 'Relevant context or constraints the roles need. Handoff prompts reuse this text.' },
      },
      required: ['title', 'request', 'change_type'],
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_begin')
      const title = requiredString(raw, 'title', 'team_begin')
      const request = requiredString(raw, 'request', 'team_begin')
      const changeType = raw.change_type
      if (typeof changeType !== 'string' || !CHANGE_TYPES.includes(changeType              )) {
        throw new TeamWorkflowError(`team_begin: change_type must be one of ${CHANGE_TYPES.join(', ')}.`, 'INVALID_CHANGE_TYPE')
      }
      const confirmedSmallBug = optionalBoolean(raw, 'confirmed_small_bug', 'team_begin') ?? false
      const localOnly = optionalBoolean(raw, 'local_only', 'team_begin') ?? false
      const background = optionalString(raw, 'background', 'team_begin')
      const agent = requireAgent(exec)
      const workspace = workspaceOf(agent)
      const now = new Date().toISOString()
      const state = createWorkflowState({
        workflowId: `tw-${randomUUID()}`,
        mainSessionId: agent.id,
        workspace,
        title,
        request,
        ...(background === undefined ? {} : { background }),
        changeType: changeType              ,
        confirmedSmallBug,
        localOnly,
        now,
      })
      // Project facts, default consensus and the shared workflow snapshot are
      // persisted before the state file triggers its sync. No model is needed.
      bootstrapTeamMemory(workspace, state, now)
      saveWorkflowState(state)
      return {
        ok: true,
        workflowId: state.workflowId,
        mode: state.mode,
        status: state.status,
        phase: state.phase,
        round: state.round,
        roundLimit: state.maxRoundsPerPhase,
        nextRole: state.nextRole,
        decision: state.triage.reason,
        stateFile: stateFileFor(agent, state),
        nextStep: nextStepFor(state),
      }
    },
  )

  const status = tool(
    'team_status',
    'Read the current team-workflow gate state, last Guardian verdict, child names (for reuse), round counters and escalation. Use before resuming or when unsure which role is allowed next.',
    EMPTY_PARAMETERS,
    async (_args, exec) => {
      const agent = requireAgent(exec)
      const state = loadWorkflowState(workspaceOf(agent), agent.id)
      if (state === undefined) {
        return {
          ok: true,
          active: false,
          hint: 'No team workflow exists for this Session. Call team_begin when starting a design, code-change or release task.',
        }
      }
      return statusPayload(state, agent)
    },
  )

  const handoff = tool(
    'team_handoff',
    'Gate-checked handoff builder. Defaults to the one role the gate allows next. Returns an explicit self-contained prompt containing the full TASK.md or an allowed delta, the previous Guardian structured verdict and the role background, plus the exact action (delegate tool or send_message). Set dispatch=true to have the plugin execute that action in-process through the Host tool registry and return only a compact dispatch result, keeping the full prompt out of the orchestrator context. Always use a returned action verbatim instead of writing your own delegation prompt. Reuses the same child for later rounds (Guardian must be reused).',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        role: { type: 'string', enum: [...TEAM_ROLE_IDS], description: 'Optional explicit role. It must equal the gate nextRole or the call is rejected.' },
        task_mode: { type: 'string', enum: ['full', 'delta'], description: 'full embeds the current TASK.md (default and required for a new child). delta embeds task_delta and is allowed when reusing an existing child; when omitted for an existing child, defaults to delta with an auto-generated summary.' },
        task_delta: { type: 'string', description: 'The TASK.md increment/change summary for a delta handoff to an existing child.' },
        background: { type: 'string', description: 'Additional background for this round (appended to the workflow background).' },
        dispatch: { type: 'boolean', description: 'When true, execute the generated delegation action in-process via the Host tools registry and return only a compact dispatch result (the full handoff prompt never enters the orchestrator context). Default false returns action for the caller to invoke unchanged.' },
      },
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_handoff')
      const agent = requireAgent(exec)
      const state = readStateOrThrow(agent)
      if (state.status !== 'active') {
        nextStepFor(state) // Keeps the message shape centralized below.
        assertHandoffAllowed(state, state.nextRole ?? 'architect')
      }
      const rawRole = raw.role
      if (rawRole !== undefined && rawRole !== null && (typeof rawRole !== 'string' || !ROLE_SET.has(rawRole))) {
        throw new TeamWorkflowError(`team_handoff: role must be one of ${TEAM_ROLE_IDS.join(', ')}.`, 'ROLE_NOT_ALLOWED')
      }
      const role = (rawRole ?? state.nextRole)                     
      if (role === null) throw new TeamWorkflowError('team_handoff: the gate has no nextRole.', 'ROLE_NOT_ALLOWED')
      assertHandoffAllowed(state, role)

      const existing = findRoleChild(state, role)
      const taskModeRaw = raw.task_mode
      const taskMode = taskModeRaw === undefined || taskModeRaw === null
        ? (existing !== undefined ? 'delta' : 'full')
        : taskModeRaw
      if (taskMode !== 'full' && taskMode !== 'delta') {
        throw new TeamWorkflowError('team_handoff: task_mode must be full or delta.', 'INVALID_HANDOFF')
      }
      let taskDelta = optionalString(raw, 'task_delta', 'team_handoff')
      const extraBackground = optionalString(raw, 'background', 'team_handoff')
      const dispatch = optionalBoolean(raw, 'dispatch', 'team_handoff') ?? false
      const bypassApproval = hitlGateBypassed(getHitl(), ctx, agent)
      const waitingApprovals = bypassApproval ? [] : pendingApprovalActions(state.workspace, agent.id)
      if (waitingApprovals.length > 0) {
        throw new TeamWorkflowError(
          `HITL_APPROVAL_REQUIRED: pending approval ${waitingApprovals[0] .id} (${waitingApprovals[0] .label}). Call team_request_approval first; the blocked command has not executed.`,
          'HITL_APPROVAL_REQUIRED',
        )
      }
      const approvedContext = approvedPromptContext(state.workspace, agent.id)
      const combinedBackground = [extraBackground?.trim(), approvedContext]
        .filter((part)                 => part !== undefined && part !== '')
        .join('\n\n')
      if (taskMode === 'delta' && existing === undefined) {
        throw new TeamWorkflowError('team_handoff: task_mode=delta is only allowed when reusing an existing child. Use task_mode=full for the first handoff.', 'INVALID_HANDOFF')
      }
      if (taskMode === 'delta' && (taskDelta === undefined || taskDelta.trim() === '')) {
        // Existing-child continuation defaults to a compact delta. If the main
        // Agent did not write one, synthesize it from the last Guardian verdict
        // and gate error instead of resending a full TASK.md.
        taskDelta = buildAutoTaskDelta(state)
      }

      const taskFile = join(state.workspace, 'TASK.md')
      let taskMd                = null
      let taskVersion                = null
      if (existsSync(taskFile)) {
        const content = readFileSync(taskFile, 'utf8')
        taskMd = content.trim() === '' ? null : content
        taskVersion = taskMd === null ? null : `sha256:${sha256Text(taskMd).slice(0, 12)}`
      }
      if (state.mode === 'fast') {
        // A fast-path fix is not allowed to inherit a stale TASK.md from a
        // previous task. Its explicit spec is the small brief built from the
        // current workflow request.
        taskMd = buildFastTaskBrief(state)
        taskVersion = `sha256:${sha256Text(taskMd).slice(0, 12)}`
      } else {
        const memory = loadTeamMemory(state.workspace, state.updatedAt)
        const baseline = memory.workflow?.workflowId === state.workflowId ? memory.workflow.baselineTaskVersion ?? null : null
        if (baseline !== null && taskVersion === baseline && state.reviews.length === 0) {
          // The root TASK.md is byte-identical to the file present before this
          // workflow began, so it belongs to a previous task. The first
          // Architect must replace it before anyone downstream receives it.
          taskMd = null
        }
      }
      if (role !== 'architect' && taskMd === null) {
        throw new TeamWorkflowError(`team_handoff: TASK.md is missing, empty or still identical to the previous workflow baseline at ${taskFile}; the Architect must create a fresh TASK.md for this workflow before this role can be handed off.`, 'MISSING_TASK_MD')
      }
      const prompt = composeHandoffPrompt(state, role, {
        taskMd,
        taskMode,
        ...(taskDelta === undefined ? {} : { taskDelta }),
        ...(combinedBackground === '' ? {} : { extraBackground: combinedBackground }),
      })
      const action = buildDelegationAction(state, role, prompt)
      const now = new Date().toISOString()
      const record                = {
        role,
        phase: state.phase,
        round: state.round,
        taskMode,
        actionTool: action.tool,
        targetName: actionTargetName(action),
        promptHash: sha256Text(prompt).slice(0, 32),
        createdAt: now,
      }
      const next                = {
        ...state,
        handoffs: [...state.handoffs, record],
        updatedAt: now,
      }
      saveWorkflowState(next)
      if (dispatch) {
        if (typeof ctx.tools.execute !== 'function') {
          throw new TeamWorkflowError('team_handoff: dispatch requires the Host tools.execute service; use dispatch=false and invoke action.tool directly.', 'INVALID_ARGS')
        }
        let batch     
        try {
          batch = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: `team-handoff-${randomUUID()}`,
              name: action.tool,
              arguments: JSON.stringify(action.arguments),
            }],
            agent,
            signal: exec.signal,
          })
        } catch (error) {
          throw new TeamWorkflowError(`team_handoff: dispatched ${action.tool} failed: ${error instanceof Error ? error.message : String(error)}`, 'DISPATCH_FAILED')
        }
        const result = batch?.results?.[0]?.result
        const isError = result === undefined || result?.isError === true
        const summary = (result?.content ?? [])
          .map((block     ) => block?.type === 'text' ? String(block.text ?? '') : '')
          .join('')
          .slice(0, 800)
        return {
          ok: !isError,
          workflowId: state.workflowId,
          role,
          mode: state.mode,
          phase: state.phase,
          round: state.round,
          roundLimit: state.maxRoundsPerPhase,
          taskMode,
          childReused: existing !== undefined,
          dispatched: true,
          dispatchedTool: action.tool,
          target: record.targetName,
          dispatchResult: { isError, summary },
          nextStep: isError
            ? 'The delegated action returned an error; inspect dispatchResult and team_status, then call team_handoff again.'
            : 'The child delegation was dispatched in-process. Wait for the child completion notice, then call team_handoff again. Do not resend a custom prompt.',
        }
      }
      return {
        ok: true,
        workflowId: state.workflowId,
        role,
        mode: state.mode,
        phase: state.phase,
        round: state.round,
        roundLimit: state.maxRoundsPerPhase,
        taskMode,
        childReused: existing !== undefined,
        action,
        nextStep: 'Call action.tool with action.arguments exactly as returned. Do not rewrite the prompt. After the child completes, call team_handoff again.',
      }
    },
  )

  const recordReview = tool(
    'team_record_review',
    'Fallback for recording Guardian\'s structured verdict manually. Use only when team_status.lastError says the automatic verdict capture failed; normally subagent/end records it automatically. Accepts { verdict, issues, summary } and advances/returns the gate with the same round limit.',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        summary: { type: 'string' },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              section: { type: 'string' },
              severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
              comment: { type: 'string' },
            },
            required: ['section', 'severity', 'comment'],
          },
        },
      },
      required: ['verdict', 'summary'],
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_record_review')
      const agent = requireAgent(exec)
      const state = readStateOrThrow(agent)
      const review                 = normalizeGuardianReview({
        verdict: raw.verdict,
        summary: raw.summary,
        issues: raw.issues ?? [],
      })
      const next = recordGuardianReview(state, review, new Date().toISOString())
      saveWorkflowState(next)
      return {
        recorded: 'manual_fallback',
        ...statusPayload(next, agent),
      }
    },
  )

  const escalate = tool(
    'team_escalate',
    'Stop an active team workflow and record an escalation that must be reported to the user (for example Coder cannot fix the problem or a human decision is required). After escalation the gate rejects further handoffs.',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', enum: [...ESCALATION_REASONS] },
        message: { type: 'string', description: 'What is blocked, what was attempted, and what the user must decide.' },
      },
      required: ['reason', 'message'],
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_escalate')
      const reason = raw.reason
      if (typeof reason !== 'string' || !ESCALATION_REASONS.includes(reason                                     )) {
        throw new TeamWorkflowError(`team_escalate: reason must be one of ${ESCALATION_REASONS.join(', ')}.`, 'INVALID_ARGS')
      }
      const message = requiredString(raw, 'message', 'team_escalate')
      const agent = requireAgent(exec)
      const state = readStateOrThrow(agent)
      const next = escalateWorkflow(state, reason                                     , message, new Date().toISOString())
      saveWorkflowState(next)
      return statusPayload(next, agent)
    },
  )

  const readMemory = tool(
    'team_read_memory',
    'Read project team memory: layer project (background/stack/structure/decisions), consensus (review/implementation/release/token-location norms), workflow (latest workflow snapshot), or all. Optional query filters entries by text/tags. Results are paginated (default 20) and summarized (default detail=summary); use detail=full and offset for the complete entry. New sessions already receive a compact memory slice and the latest workflow state in their system prompt.',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        layer: { type: 'string', enum: ['project', 'consensus', 'workflow', 'all'] },
        query: { type: 'string' },
        limit: { type: 'number', description: 'Maximum entries returned per layer (1-100, default 20).' },
        offset: { type: 'number', description: 'Zero-based entry offset for pagination (default 0).' },
        detail: { type: 'string', enum: ['summary', 'full'], description: 'summary (default) clips each entry to 240 chars; full returns complete text.' },
      },
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_read_memory')
      const layer = raw.layer === undefined ? 'all' : raw.layer
      if (layer !== 'project' && layer !== 'consensus' && layer !== 'workflow' && layer !== 'all') {
        throw new TeamWorkflowError('team_read_memory: layer must be project, consensus, workflow or all.', 'INVALID_ARGS')
      }
      const query = optionalString(raw, 'query', 'team_read_memory')
      const limit = raw.limit === undefined ? 20 : raw.limit
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new TeamWorkflowError('team_read_memory: limit must be an integer between 1 and 100.', 'INVALID_ARGS')
      }
      const offset = raw.offset === undefined ? 0 : raw.offset
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        throw new TeamWorkflowError('team_read_memory: offset must be a non-negative integer.', 'INVALID_ARGS')
      }
      const detail = raw.detail === undefined ? 'summary' : raw.detail
      if (detail !== 'summary' && detail !== 'full') {
        throw new TeamWorkflowError('team_read_memory: detail must be summary or full.', 'INVALID_ARGS')
      }
      const agent = requireAgent(exec)
      const result = readTeamMemory(workspaceOf(agent), layer, query)                       
      const paging                                                                        = {}
      for (const key of ['project', 'consensus']         ) {
        const all = result[key]
        if (!Array.isArray(all)) continue
        const page = all.slice(offset, offset + limit).map(entry => {
          if (detail === 'full' || typeof entry.text !== 'string' || entry.text.length <= 240) {
            return detail === 'full' ? entry : { ...entry, textTruncated: false }
          }
          return { ...entry, text: `${entry.text.slice(0, 240)}…`, textTruncated: true, textChars: entry.text.length }
        })
        result[key] = page
        paging[key] = { returned: page.length, total: all.length, hasMore: offset + limit < all.length }
      }
      result.paging = { offset, limit, detail, layers: paging }
      return result
    },
  )

  const addMemory = tool(
    'team_add_memory',
    'Add or deduplicate one project-memory or team-consensus entry via the memory seam. Use for durable project facts/conventions; automatic triggers already record plan pass, final review pass, user decisions and release completion. Never pass token values: for category "tokens" record only where a credential is referenced (env var name, DSH credentials reference).',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        layer: { type: 'string', enum: ['project', 'consensus'] },
        text: { type: 'string' },
        category: { type: 'string', enum: [...CONSENSUS_CATEGORIES] },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['layer', 'text'],
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_add_memory')
      const layer = raw.layer
      if (layer !== 'project' && layer !== 'consensus') {
        throw new TeamWorkflowError('team_add_memory: layer must be project or consensus.', 'INVALID_ARGS')
      }
      const text = requiredString(raw, 'text', 'team_add_memory')
      let category                               
      if (layer === 'consensus') {
        const candidate = raw.category === undefined ? 'general' : raw.category
        if (typeof candidate !== 'string' || !(CONSENSUS_CATEGORIES                     ).includes(candidate)) {
          throw new TeamWorkflowError(`team_add_memory: category must be one of ${CONSENSUS_CATEGORIES.join(', ')}.`, 'INVALID_ARGS')
        }
        category = candidate                     
      }
      if (raw.tags !== undefined && (!Array.isArray(raw.tags) || raw.tags.some(tag => typeof tag !== 'string'))) {
        throw new TeamWorkflowError('team_add_memory: tags must be an array of strings.', 'INVALID_ARGS')
      }
      const agent = requireAgent(exec)
      const result = addTeamMemory(workspaceOf(agent), layer, {
        text,
        ...(category === undefined ? {} : { category }),
        ...(raw.tags === undefined ? {} : { tags: raw.tags             }),
        source: 'tool:team_add_memory',
      })
      return {
        ok: true,
        layer,
        deduped: result.deduped,
        pruned: result.pruned,
        entry: result.entry,
        memoryFile: result.path,
      }
    },
  )

  const askUser = tool(
    'team_ask_user',
    'Blocking human-in-the-loop ASK node for true ambiguity or a user-owned decision. Calls the real userQuestions.ask on this root Agent and waits for the answer; subagents must not guess. The answer is automatically recorded as a user-decision memory trigger. Use options for a choice, or leave options to allow a custom answer. Never use this for a yes/no approval of a blocked shell command: that uses team_request_approval.',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string' },
        header: { type: 'string' },
        options: { type: 'array', items: { type: 'string' }, description: 'Optional 2-6 option labels; put the recommended label first.' },
        context: { type: 'string', description: 'Optional details shown with the question.' },
      },
      required: ['question'],
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_ask_user')
      const question = requiredString(raw, 'question', 'team_ask_user')
      const header = optionalString(raw, 'header', 'team_ask_user')
      const context = optionalString(raw, 'context', 'team_ask_user')
      let options                      
      if (raw.options !== undefined) {
        if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 6
          || raw.options.some(option => typeof option !== 'string' || option.trim() === '')) {
          throw new TeamWorkflowError('team_ask_user: options must contain 2-6 non-empty strings when supplied.', 'INVALID_ARGS')
        }
        options = raw.options.map(option => (option          ).trim())
      }
      const agent = requireAgent(exec)
      if (agent?.session?.header?.origin === 'subagent') {
        throw new TeamWorkflowError('team_ask_user: only the orchestrating root Agent may ask the human.', 'DELEGATED_CALLER')
      }
      const answer = await ctx.userQuestions.ask({
        agent,
        signal: exec.signal,
        questions: [{
          id: 'decision',
          question,
          ...(header === undefined ? {} : { header }),
          ...(context === undefined ? {} : { detail: context }),
          ...(options === undefined ? {} : { options: options.map(label => ({ label })) }),
        }],
      })
      const item = answer.answers.find(entry => entry.id === 'decision')
      const selected = item?.selected ?? []
      const custom = item?.custom?.trim()
      const answerText = custom !== undefined && custom !== ''
        ? custom
        : selected.length > 0 ? selected.join(', ') : '(skipped)'
      const workspace = workspaceOf(agent)
      const state = loadWorkflowState(workspace, agent.id)
      recordUserDecision(workspace, {
        ...(state === undefined ? {} : { workflowId: state.workflowId }),
        kind: 'ask',
        question,
        answer: answerText,
        at: new Date().toISOString(),
      })
      return {
        ok: true,
        question,
        answer: answerText,
        selected,
        ...(custom === undefined || custom === '' ? {} : { custom }),
        decisionRecorded: true,
        trigger: 'user_decision',
      }
    },
  )

  const requestApproval = tool(
    'team_request_approval',
    'HITL approval node for a blocked external-publish or dangerous command. Must be called by the orchestrating root Agent while its turn is open. Calls the real approval.request (one-shot); only allowed-once unblocks team_handoff and permits that exact command once. Rejected escalates the workflow. For retryable cancelled/unavailable outcomes the action stays pending and the request may be repeated. Does not execute the command itself.',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        approval_id: { type: 'string', description: 'Pending approval id from team_status.pendingApprovals; omit for the first pending action.' },
      },
    },
    async (args, exec) => {
      const raw = asRecord(args, 'team_request_approval')
      const agent = requireAgent(exec)
      if (agent?.session?.header?.origin === 'subagent') {
        throw new TeamWorkflowError('team_request_approval: only the orchestrating root Agent may request human approval; a subagent must report the blocked action to its parent.', 'DELEGATED_CALLER')
      }
      const state = readStateOrThrow(agent)
      if (state.status !== 'active' && state.status !== 'completed') {
        throw new TeamWorkflowError(`Team workflow is ${state.status}; approval requests are closed.`, 'GATE_CLOSED')
      }
      const workspace = workspaceOf(agent)
      const requestedId = optionalString(raw, 'approval_id', 'team_request_approval')
      const pending = pendingApprovalActions(workspace, agent.id)
      const action = requestedId === undefined ? pending[0] : pending.find(item => item.id === requestedId)
      if (action === undefined) {
        throw new TeamWorkflowError(
          requestedId === undefined
            ? 'team_request_approval: no pending approval exists for this Session.'
            : `team_request_approval: no pending approval with id ${requestedId}.`,
          'NO_PENDING_APPROVAL',
        )
      }
      const now = new Date().toISOString()
      const outcome = await ctx.approval.request({
        agent,
        toolName: action.toolName,
        ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
        reason: action.reason,
        displayReason: {
          en: `Allow ${action.label}? This one-shot approval permits only the exact command shown.`,
          zh: `是否批准这次${action.label}？一次性授权只适用于下面这一条精确命令：\n${action.command.slice(0, 500)}`,
        },
        signal: exec.signal,
      })
      setApprovalOutcome(workspace, action.id, outcome, now)
      recordUserDecision(workspace, {
        workflowId: state.workflowId,
        kind: 'approval',
        question: `批准 ${action.label}（${action.toolName}）：${action.command}`,
        answer: outcome,
        approved: outcome === 'allowed-once',
        at: now,
      })
      if (outcome === 'allowed-once') {
        const next                = { ...state, lastError: null, updatedAt: now }
        saveWorkflowState(next)
        return {
          approvalId: action.id,
          outcome,
          approved: true,
          command: action.command,
          ...statusPayload(next, agent),
          nextStep: state.status === 'completed'
            ? 'Workflow remains completed. Retry the approved exact command once; the one-shot grant is consumed by the matching pre-execute call.'
            : 'Call team_handoff again. The approved exact command is appended to the handoff prompt; let the same role retry it once.',
        }
      }
      if (outcome === 'rejected') {
        if (state.status === 'completed') {
          const next                = {
            ...state,
            lastError: `User rejected ${action.label} (${action.id}); the command did not execute and the workflow remains completed.`,
            updatedAt: now,
          }
          saveWorkflowState(next)
          return { approvalId: action.id, outcome, approved: false, command: action.command, ...statusPayload(next, agent) }
        }
        const next = escalateWorkflow(
          state,
          'approval_rejected',
          `用户拒绝对 ${action.label} 的批准请求（${action.id}）；原命令未执行，团队工作流已停止。`,
          now,
        )
        saveWorkflowState(next)
        return { approvalId: action.id, outcome, approved: false, command: action.command, ...statusPayload(next, agent) }
      }
      const next                = {
        ...state,
        lastError: `Approval ${action.id} was not granted (${outcome}); it remains pending. You may call team_request_approval again.`,
        updatedAt: now,
      }
      saveWorkflowState(next)
      return {
        approvalId: action.id,
        outcome,
        approved: false,
        retryable: true,
        command: action.command,
        ...statusPayload(next, agent),
        nextStep: 'Approval was not granted. The action remains pending; ask again with team_request_approval when appropriate.',
      }
    },
  )

  return [begin, status, handoff, recordReview, escalate, readMemory, addMemory, askUser, requestApproval]
}

function attachMemoryContributions(
  ctx                 ,
  agent     ,
  workspace        ,
  audience                             ,
)       {
  try {
    const staticDispose = agent.ctx.systemPrompt.section({
      name: MEMORY_SECTION_NAME,
      order: MEMORY_SLICE_ORDER,
      text: () => buildMemoryStaticSection(workspace, audience),
      interpolate: false,
    })
    if (typeof staticDispose === 'function') ctx.effect(() => staticDispose)
    if (typeof agent.ctx.systemPrompt.context === 'function') {
      const dynamicDispose = agent.ctx.systemPrompt.context({
        name: MEMORY_CONTEXT_NAME,
        order: MEMORY_CONTEXT_ORDER,
        text: () => buildMemoryDynamicContext(workspace, audience),
        interpolate: false,
      })
      if (typeof dynamicDispose === 'function') ctx.effect(() => dynamicDispose)
    }
  } catch (error) {
    logProblem(ctx, 'memory contribution wiring', error)
  }
}

function handleAgentCreated(ctx                 , payload     )       {
  const agent = payload?.agent
  if (agent === undefined) return
  const composed = ctx.agentPresets.composedPreset(agent.ctx)
  const isRole = typeof composed === 'string' && ROLE_SET.has(composed)
  const isSubagent = agent?.session?.header?.origin === 'subagent'
  try {
    if (isRole) {
      // Role children are leaf workers: never expose the orchestrator's
      // delegation/gate/control tools to them.
      if (isSubagent) {
        const dispose = agent.ctx.tools.restrict({
          deny: [
            ...TEAM_ROLE_IDS,
            'team_begin',
            'team_status',
            'team_handoff',
            'team_record_review',
            'team_escalate',
            'team_read_memory',
            'team_add_memory',
            'team_ask_user',
            'team_request_approval',
            'send_message',
            'list_agents',
            'wait_agent',
            'interrupt_agent',
          ],
        })
        if (typeof dispose === 'function') ctx.effect(() => dispose)
      }
      // Role-scoped, dynamic memory slice: each role registers this on its own
      // Agent context, so sibling roles never see each other's slice.
      const workspace = workspaceOf(agent)
      const role = composed              
      attachMemoryContributions(ctx, agent, workspace, role)
      return
    }
    if (isSubagent) {
      // Generic subagents inheriting the parent's (standard) preset must not
      // become second orchestrators.
      const dispose = agent.ctx.tools.restrict({
        deny: [
          ...TEAM_ROLE_IDS,
          'team_begin',
          'team_status',
          'team_handoff',
          'team_record_review',
          'team_escalate',
          'team_read_memory',
          'team_add_memory',
          'team_ask_user',
          'team_request_approval',
          'send_message',
          'list_agents',
          'wait_agent',
          'interrupt_agent',
        ],
      })
      if (typeof dispose === 'function') ctx.effect(() => dispose)
      return
    }
    const protocolDispose = agent.ctx.systemPrompt.section({
      name: PROTOCOL_SECTION_NAME,
      order: PROTOCOL_ORDER,
      text: PROTOCOL_TEXT,
    })
    if (typeof protocolDispose === 'function') ctx.effect(() => protocolDispose)
    const workspace = workspaceOf(agent)
    attachMemoryContributions(ctx, agent, workspace, 'orchestrator')
  } catch (error) {
    logProblem(ctx, 'agent/created protocol wiring', error)
  }
}

function handleSubagentStart(ctx                 , info     )       {
  try {
    const parent = ctx.agents.get(info.parentSessionId)
    if (parent === undefined) return
    const state = loadWorkflowState(workspaceOf(parent), parent.id)
    if (state === undefined || state.status !== 'active') return
    const child = ctx.agents.get(info.id)
    if (child === undefined) return
    const composed = ctx.agentPresets.composedPreset(child.ctx)
    if (typeof composed !== 'string' || !ROLE_SET.has(composed)) return
    let childName = String(info.id)
    try {
      const names = ctx.subagents.namesOf(child)
      if (typeof names?.self === 'string' && names.self !== '') childName = names.self
    } catch {
      // Fall back to the durable Session id: send_message accepts Session ids.
    }
    const next = recordChildStart(state, {
      role: composed              ,
      sessionId: String(info.id),
      name: childName,
      at: new Date().toISOString(),
    })
    saveWorkflowState(next)
  } catch (error) {
    logProblem(ctx, 'subagent/start state capture', error)
  }
}

function contentText(blocks         )         {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block)                                          => typeof block === 'object' && block !== null
      && (block                      ).type === 'text' && typeof (block                      ).text === 'string')
    .map(block => block.text)
    .join('\n')
}

function handleSubagentEnd(ctx                 , getHitl                , info     )       {
  try {
    const parent = ctx.agents.get(info.parentSessionId)
    if (parent === undefined) return
    const workspace = workspaceOf(parent)
    const state = loadWorkflowState(workspace, parent.id)
    if (state === undefined || state.status !== 'active') return
    const childRecord = state.children.find(child => child.sessionId === info.id)
    if (childRecord === undefined) return
    const role = childRecord.role
    const at = new Date().toISOString()
    const text = contentText(info.lastAssistantMessage)
    const waitingApprovals = hitlGateBypassed(getHitl(), ctx, parent) ? [] : pendingApprovalActions(workspace, parent.id)
    if (waitingApprovals.length > 0) {
      saveWorkflowState({
        ...state,
        lastError: `HITL approval required (${waitingApprovals[0] .id}): ${waitingApprovals[0] .label}. The blocked command has not executed; call team_request_approval before continuing.`,
        updatedAt: at,
      })
      return
    }
    if (role === 'guardian') {
      if (state.nextRole !== 'guardian') return
      if (info.stopReason !== 'completed') {
        saveWorkflowState({
          ...state,
          lastError: `Guardian ended with stopReason=${String(info.stopReason)}; nextRole remains guardian. Retry by following team_handoff.`,
          updatedAt: at,
        })
        return
      }
      try {
        const review = extractGuardianReview(text)
        const next = recordGuardianReview(state, review, at)
        saveWorkflowState(next)
      } catch (error) {
        saveWorkflowState({
          ...state,
          lastError: `Guardian verdict capture failed: ${error instanceof Error ? error.message : String(error)}. Check Guardian's original answer and use team_record_review only if you can verify its structured verdict.`,
          updatedAt: at,
        })
      }
      return
    }
    const next = recordRoleCompletion(state, role, String(info.stopReason), text || '(no final text)', at)
    saveWorkflowState(next)
  } catch (error) {
    logProblem(ctx, 'subagent/end state capture', error)
  }
}

function hasFinalGuardianPass(state               )          {
  return state.lastReview?.verdict === 'pass' && state.lastReview.phase === 'implementation'
}

/**
 * Read the root session's effective approval policy without changing it.
 *
 * DSH 0.3.0-rc.5's ApprovalService exposes `overrideOf(session)` (the session
 * override, or undefined) and its public `config.policy` (the deployment
 * default). Its effective policy is `overrideOf(session) ?? config.policy ??
 * 'ask'`; `effectivePolicy` itself is private, so we reproduce that read.
 * Returns undefined only when a future/foreign service exposes neither read,
 * in which case hitl=auto deliberately falls back to the normal approval flow
 * (fail-closed) rather than guessing.
 */
function readEffectiveApprovalPolicy(ctx                 , agent     )                              {
  try {
    const approval = ctx.approval       
    if (typeof approval?.overrideOf === 'function') {
      const override = approval.overrideOf(agent?.session)
      if (override === 'ask' || override === 'never') return override
    }
    if (approval?.config?.policy === 'ask' || approval?.config?.policy === 'never') return approval.config.policy
  } catch {
    // Unknown/unreadable policy is handled as undefined by the caller.
  }
  return undefined
}

/** off always bypasses approval; auto bypasses only when the effective policy is never. */
function hitlGateBypassed(hitl          , ctx                 , agent     )          {
  if (hitl === 'off') return true
  if (hitl === 'auto') return readEffectiveApprovalPolicy(ctx, agent) === 'never'
  return false
}

/**
 * Hard gate for the four host-level delegation tools. The main Agent cannot
 * bypass team_handoff by calling architect/guardian/coder/ops directly:
 * the tool must match the latest unconsumed handoff for the current phase and
 * round, including its exact target name and prompt.
 */
async function checkDelegationGate(ctx                 , hitl          , exec     )                      {
  const toolName = String(exec.name)
  const isRole = ROLE_SET.has(toolName)
  const isSend = toolName === 'send_message'
  if (!isRole && !isSend) return null
  const role = isRole ? toolName : undefined
  const agent = exec.agent
  const deny = (code        , reason        ) => ({
    kind: 'deny',
    reason: `${code}: ${reason}`,
    info: { name: 'TeamWorkflowHandoffGate', code },
  })
  if (agent === undefined) return deny('TEAM_WORKFLOW_HANDOFF_REQUIRED', '委派调用缺少 Agent 上下文，已拒绝。')
  const root = rootMainOf(ctx, agent)
  if (root === undefined) return deny('TEAM_WORKFLOW_HANDOFF_REQUIRED', '无法定位主 Agent，已拒绝委派。')
  const workspace = workspaceOf(root)
  const state = loadWorkflowState(workspace, root.id)
  if (state === undefined) {
    if (isSend) return null
    return deny('TEAM_WORKFLOW_HANDOFF_REQUIRED', `当前没有团队工作流状态；禁止直接调用 ${toolName} 工具。先 team_begin，再调用 team_handoff 并原样使用返回的 action。`)
  }
  if (state.status !== 'active') {
    if (isSend) return null
    return deny('TEAM_WORKFLOW_GATE_CLOSED', `工作流状态为 ${state.status}，不再接受新的委派（${toolName} 未启动）。`)
  }
  const pending = hitlGateBypassed(hitl, ctx, root) ? [] : pendingApprovalActions(workspace, root.id)
  if (pending.length > 0) {
    return deny('TEAM_HITL_APPROVAL_REQUIRED', `存在未决审批 ${pending[0] .id}；先由主 Agent 调用 team_request_approval，期间禁止新的委派。`)
  }
  const index = state.handoffs.length - 1
  const handoff = index >= 0 ? state.handoffs[index]  : undefined
  if (isSend) {
    if (handoff === undefined || handoff.role !== state.nextRole || handoff.phase !== state.phase || handoff.round !== state.round) {
      return deny('TEAM_WORKFLOW_HANDOFF_REQUIRED', '禁止直接调用 send_message：当前没有与 phase/round 匹配的 handoff。先调用 team_handoff 并原样执行 action。')
    }
    if (handoff.consumedAt !== undefined) {
      return deny('TEAM_WORKFLOW_HANDOFF_CONSUMED', `该 handoff 已执行过一次（${handoff.consumedAt}），不能重复发送；需要再次续接请重新 team_handoff。`)
    }
    if (handoff.actionTool !== 'send_message') {
      return deny('TEAM_WORKFLOW_HANDOFF_MISMATCH', `本步 handoff 要求使用 ${handoff.actionTool} 重新委派，不是 send_message。`)
    }
    const args = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments                            : {}
    if (args.agent !== handoff.targetName) {
      return deny('TEAM_WORKFLOW_HANDOFF_MISMATCH', `send_message 的 agent 必须与 handoff 完全一致（期望 ${handoff.targetName}，实际 ${String(args.agent)}）。`)
    }
    if (typeof args.message !== 'string' || (handoff.promptHash !== undefined && sha256Text(args.message).slice(0, 32) !== handoff.promptHash)) {
      return deny('TEAM_WORKFLOW_HANDOFF_MISMATCH', 'send_message 的 message 必须与最近一次 team_handoff 返回的 action 完全一致，不能用自定义消息绕过交接。')
    }
    const now = new Date().toISOString()
    saveWorkflowState({
      ...state,
      handoffs: state.handoffs.map((item, itemIndex) => itemIndex === index ? { ...item, consumedAt: now } : item),
      updatedAt: now,
    })
    return null
  }
  if (role === undefined) return null
  if (state.nextRole !== role) {
    return deny('TEAM_WORKFLOW_ROLE_NOT_ALLOWED', `当前 gate 只允许 ${state.nextRole ?? '无'}，拒绝直接调用 ${role}。请按 team_status/team_handoff 流程。`)
  }
  if (handoff === undefined || handoff.role !== role || handoff.phase !== state.phase || handoff.round !== state.round) {
    return deny('TEAM_WORKFLOW_HANDOFF_REQUIRED', `禁止直接调用 ${role}：没有与当前 phase/round 匹配的 handoff。先调用 team_handoff 并原样执行 action。`)
  }
  if (handoff.consumedAt !== undefined) {
    return deny('TEAM_WORKFLOW_HANDOFF_CONSUMED', `该 handoff 已执行过一次（${handoff.consumedAt}），不能重复调用 ${role}；需要再次委派请重新 team_handoff。`)
  }
  if (handoff.actionTool !== role) {
    return deny('TEAM_WORKFLOW_HANDOFF_MISMATCH', `本步 handoff 要求使用 ${handoff.actionTool}，不是重新启动 ${role}。`)
  }
  const args = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments                            : {}
  if (args.name !== handoff.targetName) {
    return deny('TEAM_WORKFLOW_HANDOFF_MISMATCH', `委派 name 必须与 handoff 完全一致（期望 ${handoff.targetName}，实际 ${String(args.name)}）。`)
  }
  if (typeof args.prompt !== 'string' || (handoff.promptHash !== undefined && sha256Text(args.prompt).slice(0, 32) !== handoff.promptHash)) {
    return deny('TEAM_WORKFLOW_HANDOFF_MISMATCH', '委派 prompt 必须与最近一次 team_handoff 返回的 action 完全一致，不能用自定义 prompt 绕过交接。')
  }
  const now = new Date().toISOString()
  saveWorkflowState({
    ...state,
    handoffs: state.handoffs.map((item, itemIndex) => itemIndex === index ? { ...item, consumedAt: now } : item),
    updatedAt: now,
  })
  return null
}

/** Hard pre-execute gate for external-publish and dangerous shell actions. */
async function handlePreToolExecute(ctx                 , getHitl                , exec     , next                    )               {
  try {
    const hitl = getHitl()
    if (typeof exec.name === 'string' && (ROLE_SET.has(exec.name) || exec.name === 'send_message')) {
      const decision = await checkDelegationGate(ctx, hitl, exec)
      if (decision !== null) return decision
      return await next()
    }
    const command = shellCommandOf(exec)
    if (command === undefined) return await next()
    const classification = classifyShellCommand(String(exec.name), command)
    const protectedVcs = classifyProtectedVcsAction(String(exec.name), command)
    if (classification === undefined && protectedVcs === undefined) return await next()
    const agent = exec.agent
    if (agent === undefined) return await next()
    const root = rootMainOf(ctx, agent)
    if (root === undefined) return await next()
    const workspace = workspaceOf(root)
    const role = roleOfAgent(ctx, agent)
    const state = loadWorkflowState(workspace, root.id)
    const relevant = state !== undefined || role !== 'orchestrator'
    if (!relevant) return await next()
    const now = new Date().toISOString()
    if (protectedVcs !== undefined) {
      if (state === undefined) return await next()
      if (!hasFinalGuardianPass(state)) {
        return {
          kind: 'deny',
          reason: `TEAM_WORKFLOW_PASS_REQUIRED: 项目规则 AGENTS.md 要求未通过 Guardian 终审 pass 不得 ${protectedVcs}；当前工作流 ${state.workflowId} 尚无终审 pass。命令未执行。`,
          info: { name: 'TeamWorkflowPassRequired', code: 'TEAM_WORKFLOW_PASS_REQUIRED' },
        }
      }
      if (classification === undefined) return await next()
    }
    if (classification !== undefined && classification.action === 'external-publish' && state !== undefined && !hasFinalGuardianPass(state)) {
      return {
        kind: 'deny',
        reason: `TEAM_WORKFLOW_PASS_REQUIRED: 项目规则 AGENTS.md 要求未通过 Guardian 终审 pass 不得 ${classification.label}；当前工作流 ${state.workflowId} 尚无终审 pass。命令未执行。`,
        info: { name: 'TeamWorkflowPassRequired', code: 'TEAM_WORKFLOW_PASS_REQUIRED' },
      }
    }
    if (classification === undefined) return await next()
    // HITL strength only controls the approval step. Final Guardian pass checks
    // above are review discipline and remain active in all three modes.
    if (hitlGateBypassed(hitl, ctx, root)) {
      traceApproval(ctx, `hitl=${hitl}${hitl === 'auto' ? ' policy=never' : ''} bypassed approval for ${role} ${exec.name}: ${classification.label}`)
      return await next()
    }
    const granted = consumeApprovalGrant(workspace, {
      mainSessionId: root.id,
      role,
      toolName: String(exec.name),
      command,
      at: now,
    })
    if (granted !== undefined) {
      traceApproval(ctx, `one-shot approval ${granted.id} consumed for ${role} ${exec.name}`)
      return await next()
    }
    if (state === undefined) {
      return {
        kind: 'deny',
        reason: `TEAM_HITL_APPROVAL_REQUIRED: ${classification.label} 被团队工作流拦截，但当前没有工作流状态；先 team_begin 再走 team_request_approval。命令未执行。`,
        info: { name: 'TeamWorkflowHitl', code: 'TEAM_HITL_NO_WORKFLOW' },
      }
    }
    if (state.status !== 'active' && state.status !== 'completed') {
      return {
        kind: 'deny',
        reason: `TEAM_HITL_APPROVAL_REQUIRED: 工作流状态为 ${state.status}，不再接受新的对外发布/危险操作；${classification.label} 未执行。`,
        info: { name: 'TeamWorkflowHitl', code: 'TEAM_HITL_GATE_CLOSED' },
      }
    }
    const action = recordPendingApproval(workspace, {
      workflowId: state.workflowId,
      mainSessionId: root.id,
      role,
      toolName: String(exec.name),
      ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
      classification,
      command,
      createdAt: now,
    })
    saveWorkflowState({
      ...state,
      lastError: `HITL approval required (${action.id}): ${action.label}. The blocked command has not executed; call team_request_approval before continuing.`,
      updatedAt: now,
    })
    traceApproval(ctx, `blocked ${role} ${exec.name}: ${action.id} ${classification.label}`)
    return {
      kind: 'deny',
      reason: `TEAM_HITL_APPROVAL_REQUIRED [${action.id}]: ${classification.label} 被团队工作流硬 gate 拦截，尚未执行。主 Agent 必须调用 team_request_approval({ approval_id: "${action.id}" })；在用户给出 allowed-once 前不要重试该命令。`,
      info: { name: 'TeamWorkflowHitl', code: 'TEAM_HITL_APPROVAL_REQUIRED', reason: action.id },
    }
  } catch (error) {
    logProblem(ctx, 'tools/pre-execute HITL gate', error)
    return await next()
  }
}

function traceApproval(ctx                 , text        )       {
  try {
    if (process.env.TEAM_WF_VERIFY_DEBUG === '1') process.stderr.write(`[team-workflow] ${text}\n`)
    else ctx.logger?.warn?.(`[team-workflow] ${text}`)
  } catch {
    // Observability must not break the tool pipeline.
  }
}

/** Register the gate tools, protocol section hook and subagent lifecycle hooks. */
export function apply(ctx                 , config                          = {})       {
  // Read on every call: a `.volatile()` schemastery field resolves to a live
  // reference whose value changes when the Plugins settings form saves.
  const getHitl = ()           => normalizeHitlMode(config)
  for (const gateTool of buildGateTools(ctx, getHitl)) {
    ctx.effect(() => ctx.tools.register(gateTool))
  }
  ctx.on('agent/created', (payload     ) => { handleAgentCreated(ctx, payload) })
  ctx.on('subagent/start', (info     ) => { handleSubagentStart(ctx, info) })
  ctx.on('subagent/end', (info     ) => { handleSubagentEnd(ctx, getHitl, info) })
  ctx.on('tools/pre-execute', (exec     , next                    ) => handlePreToolExecute(ctx, getHitl, exec, next))
  // After a live plugin reload, existing Agents must receive the same
  // protocol/tool isolation as Agents created after the reload.
  for (const agent of ctx.agents.list()) handleAgentCreated(ctx, { agent, source: 'reload' })
}


//# sourceURL=workflow-tools.ts