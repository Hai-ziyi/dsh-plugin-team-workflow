/**
 * Model-facing gate tools and event wiring for the orchestrating Agent.
 *
 * The four official `dsh-tool-subagent` instances declared in the bundle patch
 * do the actual spawning. This plugin supplies the deterministic gate around
 * them: triage, handoff preparation, round accounting, automatic Guardian
 * verdict capture from `subagent/end`, escalation, and the orchestrator-only
 * system-prompt protocol.
 */
import z from '@deepseek-ai/schemastery';
/** Cordis plugin name for the gate subpath. */
export declare const name = "team-workflow-gates";
/** Host services needed for tools, events, session lookup and role detection. */
export declare const inject: readonly ["tools", "agents", "subagents", "agentPresets", "systemPrompt", "approval", "userQuestions"];
export declare const PROTOCOL_SECTION_NAME = "team-workflow:protocol";
export declare const PROTOCOL_ORDER = 2900;
export declare const MEMORY_SECTION_NAME = "team-workflow:memory-slice";
export declare const MEMORY_SLICE_ORDER = 50;
export declare const MEMORY_CONTEXT_NAME = "team-workflow:memory-context";
export declare const MEMORY_CONTEXT_ORDER = 60;
export declare const HITL_MODES: readonly ["on", "off", "auto"];
export type HitlMode = typeof HITL_MODES[number];
export interface TeamWorkflowToolsConfig {
    readonly hitl?: HitlMode | {
        get(): HitlMode;
    };
}
/**
 * Schemastery Config schema. `.volatile()` is what makes `hitl` editable live
 * through the Host settings form (`team-workflow-tools` namespace) and visible
 * in the Plugins row configuration UI; Cordis validates the raw row config
 * against this schema before `apply` runs.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    hitl: z<"on" | "off" | "auto", "on" | "off" | "auto", "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    hitl: z<"on" | "off" | "auto", "on" | "off" | "auto", "volatile-defined">;
}>>, "plain">;
interface ToolExec {
    readonly signal: AbortSignal;
    readonly agent?: any;
    readonly callId?: string;
}
interface ToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly output: {
        readonly schema: Record<string, unknown>;
        render(args: unknown, value: unknown): Array<{
            readonly type: 'text';
            readonly text: string;
        }>;
    };
    execute(args: unknown, exec: ToolExec): Promise<unknown>;
}
interface TeamHostContext {
    readonly tools: {
        register(tool: ToolDefinition): () => void;
        execute?(input: any): Promise<any>;
    };
    readonly agents: {
        get(id: any): any | undefined;
        list(): any[];
    };
    readonly subagents: {
        namesOf(agent: any): {
            readonly self: string;
            readonly parent?: string;
        };
        rootOf(agent: any): any;
    };
    readonly agentPresets: {
        composedPreset(ctx: any): string | undefined;
    };
    readonly systemPrompt: {
        section(section: {
            readonly name: string;
            readonly order: number;
            readonly text: string | ((context?: any) => string);
            readonly interpolate?: boolean;
        }): () => void;
        context?(context: {
            readonly name: string;
            readonly order: number;
            readonly text: string | ((context?: any) => string);
            readonly interpolate?: boolean;
        }): () => void;
    };
    readonly approval: {
        request(request: any): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>;
        overrideOf?(session: any): 'ask' | 'never' | undefined;
        readonly config?: {
            readonly policy?: 'ask' | 'never';
        };
    };
    readonly userQuestions: {
        ask(request: any): Promise<{
            readonly answers: ReadonlyArray<{
                readonly id: string;
                readonly selected: readonly string[];
                readonly custom?: string;
            }>;
        }>;
    };
    on(event: string, listener: (...args: any[]) => any): unknown;
    effect(callback: () => (() => void) | void): unknown;
    readonly logger?: {
        warn(...args: any[]): void;
    };
}
export declare const PROTOCOL_TEXT: string;
/** Register the gate tools, protocol section hook and subagent lifecycle hooks. */
export declare function apply(ctx: TeamHostContext, config?: TeamWorkflowToolsConfig): void;
export {};
