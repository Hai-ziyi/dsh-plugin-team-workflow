/**
 * Preset-scoped model routing.
 *
 * A preset mounts this plugin as an ordinary child row. Its `agent/created`
 * listener is tagged with the preset scope, so it only receives freshly created
 * Agents composed under that preset. Applying the route here makes the preset's
 * model choice durable as a `model/selection` event before the first prompt.
 */

export type TeamRoleId = 'architect' | 'guardian' | 'coder' | 'ops'

export interface RoleRouteConfig {
  readonly role: TeamRoleId
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface RoutedAgent {
  readonly model: {
    select(selection: Readonly<ModelSelection>): void
  }
}

interface AgentCreatedPayload {
  readonly agent: RoutedAgent
  readonly source: string
  readonly signal?: AbortSignal
}

interface ScopedEventHost {
  on(event: 'agent/created', listener: (payload: AgentCreatedPayload) => void): unknown
  readonly tools: {
    restrict(filter: { readonly deny?: readonly string[] }): () => void
  }
  effect(callback: () => (() => void) | void): unknown
}

/** Cordis plugin name for the role router subpath. */
export const name = 'team-workflow-role-router'

/** Host-level orchestrator tools that must never reach a delegated role child. */
export const inject = ['tools'] as const

const ORCHESTRATOR_ONLY_TOOLS = [
  'architect',
  'guardian',
  'coder',
  'ops',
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
] as const

const ROLE_IDS: ReadonlySet<string> = new Set(['architect', 'guardian', 'coder', 'ops'])

function requiredString(value: unknown, field: string, role: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`team-workflow role-router (${role}): ${field} must be a non-empty string`)
  }
  return value.trim()
}

/** Validate untrusted YAML configuration and return a detached route. */
export function normalizeRoleRoute(config: unknown): RoleRouteConfig {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new TypeError('team-workflow role-router: config must be an object')
  }
  const raw = config as Record<string, unknown>
  if (typeof raw.role !== 'string' || !ROLE_IDS.has(raw.role.trim())) {
    throw new TypeError('team-workflow role-router: role must be architect, guardian, coder or ops')
  }
  const role = raw.role.trim() as TeamRoleId
  const provider = requiredString(raw.provider, 'provider', role)
  const model = requiredString(raw.model, 'model', role)
  if (
    raw.reasoningEffort !== undefined
    && (typeof raw.reasoningEffort !== 'string' || raw.reasoningEffort.trim() === '')
  ) {
    throw new TypeError(`team-workflow role-router (${role}): reasoningEffort must be a non-empty string when supplied`)
  }
  return {
    role,
    provider,
    model,
    ...(raw.reasoningEffort === undefined ? {} : { reasoningEffort: raw.reasoningEffort.trim() }),
  }
}

/** The part of a role route that `Agent.model.select` accepts. */
export function routeSelection(route: RoleRouteConfig): ModelSelection {
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
  }
}

/**
 * Select this preset's model for every fresh Agent in the preset scope.
 * Resumed Agents keep their recorded model selection, including a choice the
 * human made after creation. Input is held by the Agent factory until this
 * synchronous listener returns, so the selection is durable before turn one.
 */
export function apply(ctx: ScopedEventHost, config: unknown): void {
  const selection = Object.freeze(routeSelection(normalizeRoleRoute(config)))
  // A role preset is a leaf worker in the team. Hide the host-level team
  // delegation and gate tools from every Agent composed under this preset;
  // the preset's own declared tools stay visible because restrictions only
  // mask inherited tools.
  ctx.effect(() => ctx.tools.restrict({ deny: ORCHESTRATOR_ONLY_TOOLS }))
  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'resume') return
    agent.model.select(selection)
  })
}
