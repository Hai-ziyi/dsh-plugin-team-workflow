import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, normalizeRoleRoute, routeSelection } from '../lib/role-router.js'

const ARCHITECT = {
  role: 'architect',
  provider: 'deepseek-official',
  model: 'deepseek-v4-pro',
}

function mountRouter(config) {
  let listener
  const restrictions = []
  let effectUsed = false
  const ctx = {
    on(event, fn) {
      assert.equal(event, 'agent/created')
      listener = fn
      return () => {}
    },
    tools: {
      restrict(filter) {
        restrictions.push(filter)
        return () => {}
      },
    },
    effect(callback) {
      effectUsed = true
      callback()
    },
  }
  const selected = []
  const agent = {
    model: {
      select(selection) {
        selected.push(selection)
      },
    },
  }
  apply(ctx, config)
  assert.equal(typeof listener, 'function')
  return { agent, listener, selected, restrictions, effectUsed }
}

test('normalizes a valid role route and trims its strings', () => {
  assert.deepEqual(normalizeRoleRoute({
    role: ' architect ',
    provider: ' deepseek-official ',
    model: ' deepseek-v4-pro ',
  }), ARCHITECT)
  assert.deepEqual(normalizeRoleRoute({ ...ARCHITECT, role: 'ops', model: 'deepseek-flash', reasoningEffort: ' high ' }), {
    role: 'ops',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
})

test('rejects malformed role routes at preset activation', () => {
  for (const config of [
    null,
    [],
    'architect',
    { ...ARCHITECT, role: 'reviewer' },
    { ...ARCHITECT, provider: '' },
    { ...ARCHITECT, model: 7 },
    { ...ARCHITECT, reasoningEffort: '' },
  ]) {
    assert.throws(() => normalizeRoleRoute(config), TypeError)
  }
})

test('copies only model-selection fields out of the route config', () => {
  assert.deepEqual(routeSelection(ARCHITECT), {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
  })
})

test('selects the role route for a fresh Agent before its first prompt', () => {
  const router = mountRouter(ARCHITECT)
  router.listener({ agent: router.agent, source: 'startup' })
  assert.deepEqual(router.selected, [{
    provider: ARCHITECT.provider,
    model: ARCHITECT.model,
  }])
})

test('does not override a recorded selection when an Agent is resumed', () => {
  const router = mountRouter(ARCHITECT)
  router.listener({ agent: router.agent, source: 'resume' })
  assert.equal(router.selected.length, 0)
})

test('hides every host-level orchestrator tool from a role preset through a scoped restriction', () => {
  const router = mountRouter(ARCHITECT)
  assert.equal(router.effectUsed, true)
  assert.equal(router.restrictions.length, 1)
  assert.deepEqual(router.restrictions[0], {
    deny: [
      'architect', 'guardian', 'coder', 'ops',
      'team_begin', 'team_status', 'team_handoff', 'team_record_review', 'team_escalate',
      'team_read_memory', 'team_add_memory', 'team_ask_user', 'team_request_approval',
      'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
    ],
  })
})
