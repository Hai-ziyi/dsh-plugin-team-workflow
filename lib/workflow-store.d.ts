/**
 * Small durable store for Phase 2 gate state.
 *
 * Files live beside the project at `.dsh/team-workflow/<main-session-id>.json`.
 * This is intentionally just the gate's state, not the Phase 3 three-layer
 * team memory or its injection/compaction policy.
 */
import { type WorkflowState } from './workflow-core.js';
/** Directory holding one JSON state file per orchestrating session. */
export declare function workflowStateDirectory(workspace: string): string;
/** Absolute state path for one orchestrating Session in one workspace. */
export declare function workflowStatePath(workspace: string, mainSessionId: string): string;
/** Read the state file if present. A corrupt or foreign-version file fails loudly. */
export declare function loadWorkflowState(workspace: string, mainSessionId: string): WorkflowState | undefined;
/**
 * Persist atomically through a sibling temporary file and rename.
 * @returns the state file path so tool results can point the orchestrator to it.
 */
export declare function saveWorkflowState(state: WorkflowState): string;
