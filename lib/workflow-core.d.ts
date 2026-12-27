/**
 * Pure team-workflow state machine.
 *
 * The gate is deliberately deterministic in this module: triage decides the
 * route, Guardian verdicts advance or return the loop, every phase is capped
 * at three rounds, and no function advances after completion or escalation.
 * `workflow-tools.ts` owns I/O and event wiring around these transitions.
 */
export declare const TEAM_ROLE_IDS: readonly ["architect", "guardian", "coder", "ops"];
export type TeamRoleId = typeof TEAM_ROLE_IDS[number];
export declare const TEAM_GATE_TOOL_NAMES: readonly ["team_begin", "team_status", "team_handoff", "team_record_review", "team_escalate", "team_read_memory", "team_add_memory", "team_ask_user", "team_request_approval"];
/** Names visible only to the orchestrating Agent, never to a team role. */
export declare const TEAM_ORCHESTRATOR_TOOL_NAMES: readonly ["architect", "guardian", "coder", "ops", "team_begin", "team_status", "team_handoff", "team_record_review", "team_escalate", "team_read_memory", "team_add_memory", "team_ask_user", "team_request_approval"];
export declare const MAX_ROUNDS_PER_PHASE = 3;
export declare const CHANGE_TYPES: readonly ["small-bug", "new-feature", "uncertain", "external-impact"];
export type ChangeType = typeof CHANGE_TYPES[number];
export declare const REVIEW_VERDICTS: readonly ["pass", "fail"];
export type ReviewVerdict = typeof REVIEW_VERDICTS[number];
export declare const ISSUE_SEVERITIES: readonly ["blocker", "major", "minor"];
export type IssueSeverity = typeof ISSUE_SEVERITIES[number];
export type WorkflowMode = 'fast' | 'slow';
export type WorkflowStatus = 'active' | 'escalated' | 'completed';
export type WorkflowPhase = 'fast-fix' | 'plan' | 'implementation' | 'release' | 'done' | 'escalated';
export type ReviewPhase = 'plan' | 'implementation';
export interface GuardianIssue {
    readonly section: string;
    readonly severity: IssueSeverity;
    readonly comment: string;
}
export interface GuardianReview {
    readonly verdict: ReviewVerdict;
    readonly issues: readonly GuardianIssue[];
    readonly summary: string;
}
export interface TriageInput {
    readonly changeType: ChangeType;
    readonly confirmedSmallBug: boolean;
    readonly localOnly: boolean;
}
export interface TriageDecision {
    readonly mode: WorkflowMode;
    readonly reason: string;
    readonly changeType: ChangeType;
    readonly confirmedSmallBug: boolean;
    readonly localOnly: boolean;
}
export interface ChildRecord {
    readonly role: TeamRoleId;
    readonly sessionId: string;
    readonly name: string;
    readonly createdAt: string;
}
export interface HandoffRecord {
    readonly role: TeamRoleId;
    readonly phase: WorkflowPhase;
    readonly round: number;
    readonly taskMode: 'full' | 'delta';
    readonly actionTool: 'architect' | 'guardian' | 'coder' | 'ops' | 'send_message';
    readonly targetName: string;
    readonly promptHash?: string;
    readonly createdAt: string;
    readonly consumedAt?: string;
}
export interface DuplicateSpawn {
    readonly role: TeamRoleId;
    readonly expectedSessionId: string;
    readonly actualSessionId: string;
    readonly name: string;
    readonly createdAt: string;
}
export interface ReviewRecord extends GuardianReview {
    readonly phase: ReviewPhase;
    readonly round: number;
    readonly receivedAt: string;
}
export interface CompletionRecord {
    readonly role: TeamRoleId;
    readonly stopReason: string;
    readonly summary: string;
    readonly at: string;
}
export interface EscalationRecord {
    readonly reason: 'max_rounds' | 'cannot_fix' | 'needs_user' | 'other' | 'approval_rejected';
    readonly message: string;
    readonly phase: WorkflowPhase;
    readonly round: number;
    readonly at: string;
}
export interface WorkflowState {
    readonly version: 1;
    readonly workflowId: string;
    readonly mainSessionId: string;
    readonly workspace: string;
    readonly title: string;
    readonly request: string;
    readonly background: string;
    readonly mode: WorkflowMode;
    readonly status: WorkflowStatus;
    readonly phase: WorkflowPhase;
    readonly round: number;
    readonly maxRoundsPerPhase: 3;
    readonly nextRole: TeamRoleId | null;
    readonly triage: TriageDecision;
    readonly children: readonly ChildRecord[];
    readonly duplicateSpawns: readonly DuplicateSpawn[];
    readonly reviews: readonly ReviewRecord[];
    readonly lastReview: ReviewRecord | null;
    readonly handoffs: readonly HandoffRecord[];
    readonly lastCompletion: CompletionRecord | null;
    readonly lastError: string | null;
    readonly escalation: EscalationRecord | null;
    readonly createdAt: string;
    readonly updatedAt: string;
}
export interface CreateWorkflowInput extends TriageInput {
    readonly workflowId: string;
    readonly mainSessionId: string;
    readonly workspace: string;
    readonly title: string;
    readonly request: string;
    readonly background?: string;
    readonly now: string;
}
export interface HandoffComposeOptions {
    readonly taskMd: string | null;
    readonly taskMode: 'full' | 'delta';
    readonly taskDelta?: string;
    readonly extraBackground?: string;
}
export interface DelegateAction {
    readonly tool: TeamRoleId;
    readonly arguments: {
        readonly name: string;
        readonly description: string;
        readonly prompt: string;
    };
}
export interface SendMessageAction {
    readonly tool: 'send_message';
    readonly arguments: {
        readonly agent: string;
        readonly message: string;
    };
}
export type HandoffAction = DelegateAction | SendMessageAction;
export declare class TeamWorkflowError extends Error {
    readonly code: string;
    constructor(message: string, code?: string);
}
/** Persisted JSON must carry the state-machine version this build understands. */
export declare function isWorkflowState(value: unknown): value is WorkflowState;
/** Deterministic fast/slow triage. Only a confirmed, local, small bug is fast. */
export declare function decideTriage(input: TriageInput): TriageDecision;
/** Create a fresh, active workflow; triage alone chooses its first role. */
export declare function createWorkflowState(input: CreateWorkflowInput): WorkflowState;
/** Fast path has no Architect-created TASK.md; this brief is its explicit spec. */
export declare function buildFastTaskBrief(state: WorkflowState): string;
/** Compact delta used when an existing child is resumed without an explicit task_delta. */
export declare function buildAutoTaskDelta(state: WorkflowState): string;
/** Validate and normalize the exact structured shape Guardian is asked to return. */
export declare function normalizeGuardianReview(value: unknown): GuardianReview;
/**
 * Extract Guardian's structured verdict even when the model wrapped it in a
 * Markdown fence or added a short preface. The latest well-formed object wins.
 */
export declare function extractGuardianReview(text: string): GuardianReview;
/** A team role finished a normal turn. Only the currently allowed role can advance the gate. */
export declare function recordRoleCompletion(state: WorkflowState, role: TeamRoleId, stopReason: string, summary: string, at: string): WorkflowState;
/**
 * Apply a Guardian verdict to the current review phase. A fail returns to the
 * upstream role and increments the round; at round 3 it escalates and closes
 * the gate instead of allowing a fourth review.
 */
export declare function recordGuardianReview(state: WorkflowState, inputReview: GuardianReview, at: string): WorkflowState;
/** Record a completed Agent run as a role child, detecting unauthorized duplicate spawns. */
export declare function recordChildStart(state: WorkflowState, input: {
    readonly role: TeamRoleId;
    readonly sessionId: string;
    readonly name: string;
    readonly at: string;
}): WorkflowState;
/** First child per role is the canonical reusable instance. */
export declare function findRoleChild(state: WorkflowState, role: TeamRoleId): ChildRecord | undefined;
/** Close an active workflow with a human-readable escalation. */
export declare function escalateWorkflow(state: WorkflowState, reason: 'cannot_fix' | 'needs_user' | 'other' | 'approval_rejected', message: string, at: string): WorkflowState;
/** Fail loudly if an attempted handoff is not the role the gate currently allows. */
export declare function assertHandoffAllowed(state: WorkflowState, role: TeamRoleId): void;
/** Build the explicit handoff text. Every field the isolated child needs is inline. */
export declare function composeHandoffPrompt(state: WorkflowState, role: TeamRoleId, options: HandoffComposeOptions): string;
/** Choose the delegation tool or a send_message continuation for the gate's role. */
export declare function buildDelegationAction(state: WorkflowState, role: TeamRoleId, prompt: string): HandoffAction;
/** The model-facing action target (child name / message recipient). */
export declare function actionTargetName(action: HandoffAction): string;
/** Short status object shared by gate tools and verification. */
export declare function summarizeWorkflow(state: WorkflowState): {
    workflowId: string;
    title: string;
    mode: WorkflowMode;
    status: WorkflowStatus;
    phase: WorkflowPhase;
    round: number;
    roundLimit: 3;
    nextRole: "architect" | "guardian" | "coder" | "ops" | null;
    triage: TriageDecision;
    children: {
        role: "architect" | "guardian" | "coder" | "ops";
        name: string;
        sessionId: string;
    }[];
    lastReview: {
        verdict: "pass" | "fail";
        issues: readonly GuardianIssue[];
        summary: string;
        phase: ReviewPhase;
        round: number;
    } | null;
    escalation: EscalationRecord | null;
    lastError: string | null;
    reviewCount: number;
    handoffCount: number;
    duplicateSpawnCount: number;
    lastCompletion: CompletionRecord | null;
    workspace: string;
};
