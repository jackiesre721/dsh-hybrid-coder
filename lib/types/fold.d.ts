/**
 * Pure fold of the durable session log into the hybrid router's live state.
 *
 * Every routing decision is derived from the log (plan-mode state, the sticky
 * escalation latch, the per-turn local failure streak, and the clean premium
 * step streak), so fork, resume, and process restart recover identical routing
 * with no process-live state.
 *
 * @module @richie.liu/dsh-hybrid-coder/fold
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { RouteKind } from './types.ts';
/** The subset of configuration the fold needs to identify premium-served steps. */
export interface FoldConfig {
    premium: {
        provider: string;
    };
}
/** Facts folded about the step currently open, if any. */
export interface OpenStep {
    turn: number;
    step: number;
    /** Provider that served the step's assistant message, once it assembled. */
    provider: string | undefined;
    /** The step assembled an assistant message. */
    hadAssistant: boolean;
    /** The step produced at least one error tool result. */
    hadError: boolean;
}
/** Mutable fold state; build with {@link createHybridFoldState}. */
export interface HybridFoldState {
    /** Plan mode is active from the last `plan/mode` event. */
    planActive: boolean;
    /** The sticky premium latch set by `hybrid/route`. */
    escalated: boolean;
    /** Consecutive non-cancelled failed tool executions in the current turn. */
    consecutiveLocalFailures: number;
    /** Consecutive clean premium steps since the last escalation. */
    cleanPremiumSteps: number;
    /** Open step facts while a step is between `step/start` and `step/end`. */
    openStep: OpenStep | undefined;
}
/** Classification of one tool execution result for the failure streak. */
export type ToolOutcome = 'failure' | 'aborted' | 'ok';
/** Fresh state before any event is folded. */
export declare function createHybridFoldState(): HybridFoldState;
/**
 * The route in force given folded state: premium while planning or escalated,
 * otherwise local.
 * @param state - folded router state.
 * @returns the selected route kind.
 */
export declare function effectiveRoute(state: HybridFoldState): RouteKind;
/**
 * Classify one tool execution result for the local failure streak.
 * @param result - a normalized tool execution outcome.
 * @returns `failure` for a model-attributable error, `aborted` for
 *   cancellation results (excluded from the streak), or `ok`.
 */
export declare function classifyToolResult(result: {
    readonly isError: boolean;
    readonly error?: {
        readonly info?: {
            readonly code?: string;
        };
    };
}): ToolOutcome;
/**
 * Fold one event into mutable state. Exposed for the invariant companion,
 * which folds the committed prefix before applying a candidate event.
 * @param state - state mutated in place.
 * @param event - durable session event to apply.
 * @param config - router configuration naming the premium provider.
 */
export declare function foldHybridEvent(state: HybridFoldState, event: SessionEvent, config: FoldConfig): void;
/**
 * Fold every event into fresh state.
 * @param events - durable session events in order.
 * @param config - router configuration naming the premium provider.
 * @returns the resulting state.
 */
export declare function foldHybrid(events: readonly SessionEvent[], config: FoldConfig): HybridFoldState;
//# sourceMappingURL=fold.d.ts.map