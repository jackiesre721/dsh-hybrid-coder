/**
 * Public configuration types and the durable `hybrid/route` session event for
 * the dual-model routing policy.
 *
 * @module @richie.liu/dsh-hybrid-coder/types
 */
/** The strong model route that owns planning, escalations, and recovery. */
export interface PremiumRoute {
    /** Registered provider route for the premium model. */
    provider: string;
    /** Provider-owned premium model id. */
    model: string;
    /** Adapter-owned reasoning effort applied only to premium requests; absent uses the provider default. */
    reasoningEffort?: string;
}
/** The local model route that owns ordinary implementation steps. */
export interface LocalRoute {
    /** Registered provider route for the local model (e.g. an Ollama route). */
    provider: string;
    /** Provider-owned local model id. */
    model: string;
}
/** Failure and recovery thresholds governing the local-to-premium latch. */
export interface EscalationConfig {
    /** Consecutive non-cancelled failed tool executions in one turn that escalate to premium. */
    failureThreshold: number;
    /** Consecutive clean premium steps that de-escalate back to local. */
    premiumStepsBeforeDeescalation: number;
}
/** The routing-policy plugin configuration. */
export interface HybridCoderConfig {
    /** Premium route used for planning and recovery. */
    premium: PremiumRoute;
    /** Local route used for ordinary implementation steps. */
    local: LocalRoute;
    /** Failure and recovery thresholds. */
    escalation: EscalationConfig;
}
/** Which route served a step or owns the current latch. */
export type RouteKind = 'premium' | 'local';
/** Why a durable route transition was appended. */
export type RouteReason = 'tool-failures' | 'request-failure' | 'recovered';
/** Payload of the durable `hybrid/route` session event. */
export interface HybridRouteEventData {
    /** The route now in force after this transition. */
    to: RouteKind;
    /** What triggered the transition. */
    reason: RouteReason;
    /** Turn open when the transition was decided. */
    turn: number;
    /** Step open when the transition was decided. */
    step: number;
}
declare module '@deepseek-ai/dsh-session/types' {
    interface SessionEventMap {
        /**
         * Durable, non-surface record of one sticky routing transition: a local
         * failure streak or transport failure escalates to premium, and a clean
         * premium streak recovers to local. Plan-mode premium routing is derived
         * each step from `plan/mode` and is not persisted here.
         */
        'hybrid/route': HybridRouteEventData;
    }
}
//# sourceMappingURL=types.d.ts.map