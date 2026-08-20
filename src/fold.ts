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

import type { SessionEvent } from '@deepseek-ai/dsh-session'
// Type-only: pulls the `plan/mode` SessionEventMap augmentation into this module.
import type {} from '@deepseek-ai/dsh-plan-mode'
import { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import type { RouteKind } from './types.ts'

/** The subset of configuration the fold needs to identify premium-served steps. */
export interface FoldConfig {
  premium: { provider: string }
}

/** Tool outcomes that do not indicate a model-capability failure. */
const ABORTED_CODES = new Set<string>([TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH])

/** Facts folded about the step currently open, if any. */
export interface OpenStep {
  turn: number
  step: number
  /** Provider that served the step's assistant message, once it assembled. */
  provider: string | undefined
  /** The step assembled an assistant message. */
  hadAssistant: boolean
  /** The step produced at least one error tool result. */
  hadError: boolean
}

/** Mutable fold state; build with {@link createHybridFoldState}. */
export interface HybridFoldState {
  /** Plan mode is active from the last `plan/mode` event. */
  planActive: boolean
  /** The sticky premium latch set by `hybrid/route`. */
  escalated: boolean
  /** Consecutive non-cancelled failed tool executions in the current turn. */
  consecutiveLocalFailures: number
  /** Consecutive clean premium steps since the last escalation. */
  cleanPremiumSteps: number
  /** Open step facts while a step is between `step/start` and `step/end`. */
  openStep: OpenStep | undefined
}

/** Classification of one tool execution result for the failure streak. */
export type ToolOutcome = 'failure' | 'aborted' | 'ok'

/** Fresh state before any event is folded. */
export function createHybridFoldState(): HybridFoldState {
  return {
    planActive: false,
    escalated: false,
    consecutiveLocalFailures: 0,
    cleanPremiumSteps: 0,
    openStep: undefined,
  }
}

/**
 * The route in force given folded state: premium while planning or escalated,
 * otherwise local.
 * @param state - folded router state.
 * @returns the selected route kind.
 */
export function effectiveRoute(state: HybridFoldState): RouteKind {
  return state.escalated || state.planActive ? 'premium' : 'local'
}

/**
 * Classify one tool execution result for the local failure streak.
 * @param result - a normalized tool execution outcome.
 * @returns `failure` for a model-attributable error, `aborted` for
 *   cancellation results (excluded from the streak), or `ok`.
 */
export function classifyToolResult(result: {
  readonly isError: boolean
  readonly error?: { readonly info?: { readonly code?: string } }
}): ToolOutcome {
  if (!result.isError) return 'ok'
  const code = result.error?.info?.code
  if (code !== undefined && ABORTED_CODES.has(code)) return 'aborted'
  return 'failure'
}

/**
 * Fold one event into mutable state. Exposed for the invariant companion,
 * which folds the committed prefix before applying a candidate event.
 * @param state - state mutated in place.
 * @param event - durable session event to apply.
 * @param config - router configuration naming the premium provider.
 */
export function foldHybridEvent(
  state: HybridFoldState,
  event: SessionEvent,
  config: FoldConfig,
): void {
  switch (event.type) {
    case 'plan/mode':
      state.planActive = event.data.active
      break
    case 'hybrid/route':
      if (event.data.to === 'premium') {
        // A fresh escalation starts the clean-streak at zero; premium steps
        // counted before it (e.g. plan mode) must not trigger instant recovery.
        state.escalated = true
        state.cleanPremiumSteps = 0
      } else {
        state.escalated = false
        state.cleanPremiumSteps = 0
      }
      break
    case 'turn/start':
      state.consecutiveLocalFailures = 0
      break
    case 'step/start':
      state.openStep = {
        turn: event.data.turn,
        step: event.data.step,
        provider: undefined,
        hadAssistant: false,
        hadError: false,
      }
      break
    case 'assistant/message': {
      const open = state.openStep
      if (open !== undefined
        && open.turn === event.data.turn
        && open.step === event.data.step) {
        open.hadAssistant = true
        open.provider = event.data.message.source.provider
      }
      break
    }
    case 'tool/result': {
      const open = state.openStep
      const inOpenStep = open !== undefined
        && open.turn === event.data.turn
        && open.step === event.data.step
      // The tool-result block's `isError` is the always-persisted failure
      // signal; `error` only carries machine identity when the tool threw a
      // coded error, so a plain Error (no `info`) must still count as failure.
      const failed = event.data.message.content[0].isError === true
      if (failed) {
        if (inOpenStep) open.hadError = true
        // Count against the streak only when local was effectively serving:
        // the latch/plan state at this event decides which route owned it.
        if (effectiveRoute(state) === 'local'
          && !ABORTED_CODES.has(event.data.error?.code ?? '')) {
          state.consecutiveLocalFailures += 1
        }
      } else if (effectiveRoute(state) === 'local') {
        state.consecutiveLocalFailures = 0
      }
      break
    }
    case 'step/end': {
      const open = state.openStep
      if (open !== undefined
        && open.turn === event.data.turn
        && open.step === event.data.step) {
        if (open.hadAssistant
          && open.provider === config.premium.provider
          && !open.hadError) {
          state.cleanPremiumSteps += 1
        } else if (open.provider !== config.premium.provider) {
          // A local-served step (even a clean one) breaks a premium clean streak.
          state.cleanPremiumSteps = 0
        }
      }
      state.openStep = undefined
      break
    }
    default:
      break
  }
}

/**
 * Fold every event into fresh state.
 * @param events - durable session events in order.
 * @param config - router configuration naming the premium provider.
 * @returns the resulting state.
 */
export function foldHybrid(
  events: readonly SessionEvent[],
  config: FoldConfig,
): HybridFoldState {
  const state = createHybridFoldState()
  for (const event of events) foldHybridEvent(state, event, config)
  return state
}
