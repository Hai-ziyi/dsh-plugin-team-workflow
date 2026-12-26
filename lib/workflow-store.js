/**
 * Small durable store for Phase 2 gate state.
 *
 * Files live beside the project at `.dsh/team-workflow/<main-session-id>.json`.
 * This is intentionally just the gate's state, not the Phase 3 three-layer
 * team memory or its injection/compaction policy.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isWorkflowState,                    } from './workflow-core.js'
import { syncWorkflowMemory } from './team-memory.js'

/** Directory holding one JSON state file per orchestrating session. */
export function workflowStateDirectory(workspace        )         {
  return join(workspace, '.dsh', 'team-workflow')
}

function safeSessionFileName(sessionId        )         {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  if (safe === '') throw new Error('team-workflow: main session id cannot be mapped to a state file')
  return `${safe}.json`
}

/** Absolute state path for one orchestrating Session in one workspace. */
export function workflowStatePath(workspace        , mainSessionId        )         {
  return join(workflowStateDirectory(workspace), safeSessionFileName(mainSessionId))
}

/** Read the state file if present. A corrupt or foreign-version file fails loudly. */
export function loadWorkflowState(workspace        , mainSessionId        )                            {
  const path = workflowStatePath(workspace, mainSessionId)
  if (!existsSync(path)) return undefined
  let parsed         
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`team-workflow: cannot parse gate state at ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isWorkflowState(parsed)) {
    throw new Error(`team-workflow: gate state at ${path} is not a version 1 workflow state`)
  }
  return parsed
}

/**
 * Persist atomically through a sibling temporary file and rename.
 * @returns the state file path so tool results can point the orchestrator to it.
 */
export function saveWorkflowState(state               )         {
  const dir = workflowStateDirectory(state.workspace)
  mkdirSync(dir, { recursive: true })
  const path = workflowStatePath(state.workspace, state.mainSessionId)
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
  // The shared project memory always tracks the latest workflow state and
  // fires its sediment triggers from the same durable transition.
  syncWorkflowMemory(state)
  return path
}


//# sourceURL=workflow-store.ts