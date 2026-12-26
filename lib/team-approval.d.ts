/**
 * Phase 3 HITL hard gate: external-publish and dangerous shell actions.
 *
 * Subagent Sessions have their approval policy pinned to `never` by DSH, and
 * userQuestions rejects delegated callers. The child therefore cannot prompt
 * the human itself. The tools/pre-execute hook denies the command, records a
 * one-shot pending approval for the orchestrating (root) Agent, and the root
 * must call `team_request_approval` inside its own open turn. Only an
 * `allowed-once` outcome grants that exact command, and the grant is consumed
 * by the next matching call.
 */
import type { TeamRoleId } from './workflow-core.js';
export type HitlActionKind = 'external-publish' | 'dangerous-operation';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'unavailable' | 'consumed';
export interface HitlClassification {
    readonly action: HitlActionKind;
    readonly label: string;
}
export interface ApprovalAction {
    readonly id: string;
    readonly workflowId: string;
    readonly mainSessionId: string;
    readonly role: TeamRoleId | 'orchestrator';
    readonly toolName: string;
    readonly callId: string | null;
    readonly action: HitlActionKind;
    readonly label: string;
    readonly command: string;
    readonly reason: string;
    readonly createdAt: string;
    readonly status: ApprovalStatus;
    readonly decidedAt?: string;
    readonly consumedAt?: string;
    readonly lastOutcome?: string;
}
/** Short stable identity for exact approval matching (same root, role, tool, command). */
export declare function approvalFingerprint(input: {
    readonly mainSessionId: string;
    readonly role: TeamRoleId | 'orchestrator';
    readonly toolName: string;
    readonly command: string;
}): string;
/**
 * Conservative lexical classifier. It catches common external-publish and
 * destructive shell commands; the protocol still requires the orchestrator to
 * request approval for any explicitly risky action the classifier cannot see.
 */
export declare function classifyShellCommand(toolName: string, command: string): HitlClassification | undefined;
/** Local VCS actions that the project AGENTS.md allows only after final Guardian pass. */
export declare function classifyProtectedVcsAction(toolName: string, command: string): 'commit' | 'tag' | undefined;
export declare function readApprovalActions(workspace: string): ApprovalAction[];
export declare function pendingApprovalActions(workspace: string, mainSessionId: string): ApprovalAction[];
export declare function openApprovalGrants(workspace: string, mainSessionId: string, role?: TeamRoleId | 'orchestrator'): ApprovalAction[];
/** Record or reuse the pending approval for an exact blocked operation. */
export declare function recordPendingApproval(workspace: string, input: {
    readonly workflowId: string;
    readonly mainSessionId: string;
    readonly role: TeamRoleId | 'orchestrator';
    readonly toolName: string;
    readonly callId?: string;
    readonly classification: HitlClassification;
    readonly command: string;
    readonly createdAt: string;
}): ApprovalAction;
/** Mark a pending action as decided (approved / rejected / retryable outcome). */
export declare function setApprovalOutcome(workspace: string, id: string, outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable', at: string): ApprovalAction;
/**
 * Match an approved one-shot grant and consume it. Matching is exact on
 * root Session, caller role, tool name and normalized command.
 */
export declare function consumeApprovalGrant(workspace: string, input: {
    readonly mainSessionId: string;
    readonly role: TeamRoleId | 'orchestrator';
    readonly toolName: string;
    readonly command: string;
    readonly at: string;
}): ApprovalAction | undefined;
