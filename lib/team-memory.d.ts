/**
 * Persistent, project-scoped team memory for Phase 3.
 *
 * Three layers live in `.dsh/team-workflow/memory.json`:
 *   - project: background, stack, structure, accepted decisions;
 *   - consensus: review / implementation / release / token-location norms;
 *   - workflow: the latest workflow snapshot, readable from a new session.
 *
 * Writes are fingerprinted (deduplicated), timestamped, and compacted to a
 * fixed per-layer cap. No model call is involved in trigger-based sediment.
 */
import { type TeamRoleId, type WorkflowState } from './workflow-core.js';
export declare const CONSENSUS_CATEGORIES: readonly ["review", "implementation", "release", "tokens", "general"];
export type ConsensusCategory = typeof CONSENSUS_CATEGORIES[number];
export type MemoryLayer = 'project' | 'consensus';
/** Never persist common credential shapes, even if a caller accidentally passes one. */
export declare function redactSecrets(input: string): string;
export declare const MAX_ENTRIES_PER_LAYER = 64;
export declare const MAX_ENTRY_CHARS = 2400;
export interface MemoryEntry {
    readonly id: string;
    readonly fingerprint: string;
    readonly text: string;
    readonly category?: ConsensusCategory;
    readonly tags: readonly string[];
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly source: string;
    readonly seenCount: number;
}
export interface WorkflowMemorySnapshot {
    readonly workflowId: string;
    readonly title: string;
    readonly mode: 'fast' | 'slow';
    readonly status: 'active' | 'escalated' | 'completed';
    readonly phase: string;
    readonly round: number;
    readonly roundLimit: number;
    readonly nextRole: TeamRoleId | null;
    readonly taskFile: 'TASK.md';
    readonly taskVersion: string | null;
    readonly baselineTaskVersion?: string | null;
    readonly todos: readonly string[];
    readonly reviewCount: number;
    readonly lastReview: {
        readonly verdict: 'pass' | 'fail';
        readonly issues: readonly unknown[];
        readonly summary: string;
        readonly phase: 'plan' | 'implementation';
        readonly round: number;
        readonly receivedAt: string;
    } | null;
    readonly lastDecision: {
        readonly kind: 'approval' | 'ask';
        readonly question: string;
        readonly answer: string;
        readonly at: string;
    } | null;
    readonly lastEscalation: WorkflowState['escalation'];
    readonly updatedAt: string;
}
export interface TeamMemoryStats {
    writes: number;
    deduped: number;
    pruned: number;
    lastCompactedAt: string | null;
    maxEntriesPerLayer: number;
    maxEntryChars: number;
}
export interface TeamMemoryStore {
    readonly version: 1;
    readonly workspace: string;
    readonly project: readonly MemoryEntry[];
    readonly consensus: readonly MemoryEntry[];
    workflow: WorkflowMemorySnapshot | null;
    stats: TeamMemoryStats;
    readonly updatedAt?: string;
}
export interface AddMemoryInput {
    readonly text: string;
    readonly category?: ConsensusCategory;
    readonly tags?: readonly string[];
    readonly source?: string;
}
export interface UserDecisionInput {
    readonly workflowId?: string;
    readonly kind: 'approval' | 'ask';
    readonly question: string;
    readonly answer: string;
    readonly at: string;
    readonly approved?: boolean;
}
/** Stable public path for tests and documentation. */
export declare function teamMemoryPath(workspace: string): string;
/** Read memory for a workspace. Missing files synthesize the default consensus in memory. */
export declare function loadTeamMemory(workspace: string, at?: string): TeamMemoryStore;
/** Atomic memory write; the same directory is shared by every Session in this workspace. */
export declare function saveTeamMemory(store: TeamMemoryStore, workspace: string): string;
/** Upsert one entry by normalized text/category, then dedupe and compact its layer. */
export declare function upsertMemoryEntry(store: TeamMemoryStore, layer: MemoryLayer, input: AddMemoryInput, at?: string): {
    readonly entry: MemoryEntry;
    readonly deduped: boolean;
    readonly pruned: number;
};
/** Convenience wrapper used by memory tools. */
export declare function addTeamMemory(workspace: string, layer: MemoryLayer, input: AddMemoryInput, at?: string): {
    path: string;
    entry: MemoryEntry;
    deduped: boolean;
    pruned: number;
};
/** Text-block mapping for callers rendering an already fetched memory store. */
export declare function memoryEntryLine(entry: MemoryEntry): string;
/** Create project facts + consensus defaults when a workflow starts, without a model request. */
export declare function bootstrapTeamMemory(workspace: string, state: WorkflowState, at: string): TeamMemoryStore;
/** Build the single-snapshot workflow layer and fire the automatic memory triggers. */
export declare function syncWorkflowMemory(state: WorkflowState): {
    triggered: string[];
};
/** Persist a human decision as a project-memory entry and in the workflow snapshot. */
export declare function recordUserDecision(workspace: string, input: UserDecisionInput): TeamMemoryStore;
export type MemorySliceAudience = TeamRoleId | 'orchestrator';
/**
 * Text for the dynamic `team-workflow:memory-slice` prompt section.
 * Each role receives only its own slice; the orchestrator receives project
 * facts and the latest workflow snapshot for new-session recovery.
 */
export declare function buildMemorySliceText(workspace: string, audience: MemorySliceAudience): string;
/**
 * Stable system-prompt part: only team consensus that rarely changes.
 * Workflow state and episodic project memory are separate runtime contexts so
 * the system prompt prefix stays stable across workflow transitions.
 */
export declare function buildMemoryStaticSection(workspace: string, audience: MemorySliceAudience): string;
/**
 * Volatile runtime context: project facts, workflow snapshot and per-role
 * task state. DSH appends context as sourced user-role snapshots instead of
 * mutating the system prompt prefix.
 */
export declare function buildMemoryDynamicContext(workspace: string, audience: MemorySliceAudience): string;
/** Human-readable memory summary for the read-memory tool. */
export declare function readTeamMemory(workspace: string, layer: 'project' | 'consensus' | 'workflow' | 'all', query?: string): Record<string, unknown>;
