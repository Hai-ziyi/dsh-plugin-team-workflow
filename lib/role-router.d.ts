/**
 * Preset-scoped model routing.
 *
 * A preset mounts this plugin as an ordinary child row. Its `agent/created`
 * listener is tagged with the preset scope, so it only receives freshly created
 * Agents composed under that preset. Applying the route here makes the preset's
 * model choice durable as a `model/selection` event before the first prompt.
 */
export type TeamRoleId = 'architect' | 'guardian' | 'coder' | 'ops';
export interface RoleRouteConfig {
    readonly role: TeamRoleId;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
export interface ModelSelection {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
interface RoutedAgent {
    readonly model: {
        select(selection: Readonly<ModelSelection>): void;
    };
}
interface AgentCreatedPayload {
    readonly agent: RoutedAgent;
    readonly source: string;
    readonly signal?: AbortSignal;
}
interface ScopedEventHost {
    on(event: 'agent/created', listener: (payload: AgentCreatedPayload) => void): unknown;
    readonly tools: {
        restrict(filter: {
            readonly deny?: readonly string[];
        }): () => void;
    };
    effect(callback: () => (() => void) | void): unknown;
}
/** Cordis plugin name for the role router subpath. */
export declare const name = "team-workflow-role-router";
/** Host-level orchestrator tools that must never reach a delegated role child. */
export declare const inject: readonly ["tools"];
/** Validate untrusted YAML configuration and return a detached route. */
export declare function normalizeRoleRoute(config: unknown): RoleRouteConfig;
/** The part of a role route that `Agent.model.select` accepts. */
export declare function routeSelection(route: RoleRouteConfig): ModelSelection;
/**
 * Select this preset's model for every fresh Agent in the preset scope.
 * Resumed Agents keep their recorded model selection, including a choice the
 * human made after creation. Input is held by the Agent factory until this
 * synchronous listener returns, so the selection is durable before turn one.
 */
export declare function apply(ctx: ScopedEventHost, config: unknown): void;
export {};
