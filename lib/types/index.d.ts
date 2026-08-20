/**
 * Dual-model routing policy: a premium model plans and recovers, a local model
 * implements ordinary steps. The plugin rewrites the request route at the
 * agent loop's `agent/request` waterfall; it never transports requests itself.
 *
 * All routing state folds from the durable session log (plan mode, the sticky
 * escalation latch, the per-turn local failure streak, and the clean premium
 * step streak), so fork, resume, and process restart recover identical routing.
 *
 * @module @richie.liu/dsh-hybrid-coder
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { HybridCoderConfig } from './types.ts';
export type { HybridRouteEventData, PremiumRoute, LocalRoute, EscalationConfig, RouteKind, RouteReason, } from './types.ts';
export { foldHybrid, foldHybridEvent, createHybridFoldState, effectiveRoute, classifyToolResult } from './fold.ts';
export type { FoldConfig, HybridFoldState, OpenStep, ToolOutcome } from './fold.ts';
export { buildEscalationGuidance } from './guidance.ts';
export type { FailedToolCall } from './guidance.ts';
/** Cordis plugin name. */
export declare const name = "hybrid-coder";
/** Required services: the LLM runtime for provider-route validation. */
export declare const inject: string[];
/** The routing-policy plugin configuration. */
export type Config = HybridCoderConfig;
/** Runtime schema for {@link Config}. */
export declare const Config: z<Config>;
/**
 * Install the dual-model routing listeners.
 * @param ctx - plugin context owning the listeners and provider validation.
 * @param raw - deployment routing configuration.
 */
export declare function apply(ctx: Context, raw: Config): void;
//# sourceMappingURL=index.d.ts.map