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

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ReasoningEffortId, createUserMessage, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH, type ToolExecution, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { classifyToolResult, effectiveRoute, foldHybrid, type HybridFoldState } from './fold.ts'
import { buildEscalationGuidance, type FailedToolCall } from './guidance.ts'
import type { HybridCoderConfig, RouteKind } from './types.ts'

export type {
  HybridRouteEventData,
  PremiumRoute,
  LocalRoute,
  EscalationConfig,
  RouteKind,
  RouteReason,
} from './types.ts'
export { foldHybrid, foldHybridEvent, createHybridFoldState, effectiveRoute, classifyToolResult } from './fold.ts'
export type { FoldConfig, HybridFoldState, OpenStep, ToolOutcome } from './fold.ts'
export { buildEscalationGuidance } from './guidance.ts'
export type { FailedToolCall } from './guidance.ts'

/** Cordis plugin name. */
export const name = 'hybrid-coder'
/** Required services: the LLM runtime for provider-route validation. */
export const inject = ['llm']

/** The routing-policy plugin configuration. */
export type Config = HybridCoderConfig

const DEFAULT_FAILURE_THRESHOLD = 2
const DEFAULT_PREMIUM_STEPS_BEFORE_DEESCALATION = 2

/** Runtime schema for {@link Config}. */
// oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the inferred schema type is structural, not the Config contract
export const Config: z<Config> = z.object({
  premium: z.object({
    provider: z.string().required(),
    model: z.string().required(),
    reasoningEffort: z.string(),
  }),
  local: z.object({
    provider: z.string().required(),
    model: z.string().required(),
  }),
  escalation: z.object({
    failureThreshold: z.number().step(1).min(1).default(DEFAULT_FAILURE_THRESHOLD),
    premiumStepsBeforeDeescalation: z.number().step(1).min(1).default(DEFAULT_PREMIUM_STEPS_BEFORE_DEESCALATION),
  }),
}) as unknown as z<Config>

const PLUGIN_SOURCE = '@richie.liu/dsh-hybrid-coder'
const TRANSPORT_FAILURE_CODES = new Set(['TRANSPORT', 'TIMEOUT'])

/** Throw on unknown or invalid deployment config before the plugin activates. */
function resolveConfig(raw: Config): Config {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- defensive: apply() may run before schema validation fills defaults
  const failureThreshold = raw.escalation?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- defensive: apply() may run before schema validation fills defaults
  const premiumStepsBeforeDeescalation = raw.escalation?.premiumStepsBeforeDeescalation
    ?? DEFAULT_PREMIUM_STEPS_BEFORE_DEESCALATION
  const escalation = { failureThreshold, premiumStepsBeforeDeescalation }
  for (const [key, value] of Object.entries(escalation)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`hybrid-coder: escalation.${key} must be an integer >= 1, got ${value}`)
    }
  }
  if (raw.premium.provider === raw.local.provider && raw.premium.model === raw.local.model) {
    throw new Error('hybrid-coder: premium and local routes must differ')
  }
  return {
    premium: { ...raw.premium },
    local: { ...raw.local },
    escalation,
  }
}

/** The route selected for the next request, plus whether a recovery fires. */
interface RouteDecision {
  route: RouteKind
  /** True when a clean premium streak should de-escalate on this request. */
  recover: boolean
}

/**
 * Decide the next route from folded state, applying the de-escalation rule
 * without mutating state so identity assembly and the request waterfall agree.
 */
function resolveRoute(state: HybridFoldState, config: Config): RouteDecision {
  if (state.escalated
    && !state.planActive
    && state.cleanPremiumSteps >= config.escalation.premiumStepsBeforeDeescalation) {
    return { route: 'local', recover: true }
  }
  return { route: effectiveRoute(state), recover: false }
}

/** Apply a candidate tool outcome to a copy of folded state for thresholding. */
function withToolOutcome(
  state: HybridFoldState,
  outcome: 'failure' | 'aborted' | 'ok',
): HybridFoldState {
  if (outcome === 'failure') {
    return { ...state, consecutiveLocalFailures: state.consecutiveLocalFailures + 1 }
  }
  if (outcome === 'ok') return { ...state, consecutiveLocalFailures: 0 }
  return state
}

/** Provider/model pair for a route kind. */
function routeTarget(config: Config, route: RouteKind): { provider: string; model: string } {
  return route === 'premium'
    ? { provider: config.premium.provider, model: config.premium.model }
    : { provider: config.local.provider, model: config.local.model }
}

/** Open turn/step at the tail of the log. */
function openTurnStep(events: readonly SessionEvent[]): { turn: number; step: number } | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
    const event = events[i]!
    if (event.type === 'step/start') return { turn: event.data.turn, step: event.data.step }
    if (event.type === 'turn/end' || event.type === 'step/end') return undefined
  }
  return undefined
}

/** Extract plain text from a tool result message, including nested tool-result blocks. */
function toolResultText(message: { readonly content: readonly unknown[] }): string {
  const textBlocks = message.content.flatMap(block =>
    typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result'
      ? (block as { content?: readonly unknown[] }).content ?? []
      : [block])
  const texts: string[] = []
  for (const block of textBlocks) {
    if (typeof block !== 'object' || block === null) continue
    const text = (block as { text?: unknown }).text
    if (typeof text === 'string' && text.length > 0) texts.push(text)
  }
  return texts.join('\n')
}

/** Map a tool call id to its model-supplied name from the current log. */
function toolName(events: readonly SessionEvent[], callId: string): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
    const event = events[i]!
    if (event.type === 'tool/call' && event.data.callId === callId) return event.data.name
  }
  return callId
}

/** Recent non-cancelled failed tool calls in the open turn, plus the current one. */
function recentFailures(
  events: readonly SessionEvent[],
  current: FailedToolCall,
  max: number,
): FailedToolCall[] {
  const openTurn = events.findLast(event => event.type === 'turn/start')?.data.turn
  const failures: FailedToolCall[] = []
  if (openTurn !== undefined) {
    for (const event of events) {
      if (event.type !== 'tool/result' || event.data.turn !== openTurn) continue
      // Same always-persisted failure signal as the fold: the tool-result
      // block's `isError`, not the optional machine error identity.
      if (event.data.message.content[0].isError !== true) continue
      const code = event.data.error?.code
      if (code === TOOL_ABORTED || code === TOOL_ABORTED_BEFORE_DISPATCH) continue
      const text = toolResultText(event.data.message).trim()
      failures.push({
        name: toolName(events, event.data.message.source.callId),
        // Plain Errors carry no machine identity, so `error` may be absent
        // entirely; fall back to the persisted result text only.
        message: text.length > 0 ? text : (event.data.error?.name ?? ''),
      })
    }
  }
  failures.push(current)
  return failures.slice(-max)
}

/**
 * Install the dual-model routing listeners.
 * @param ctx - plugin context owning the listeners and provider validation.
 * @param raw - deployment routing configuration.
 */
export function apply(ctx: Context, raw: Config): void {
  const config = resolveConfig(raw)
  const validated = new WeakSet<Session>()

  /** Assert both configured providers are registered before the first request. */
  function ensureProviders(session: Session): void {
    if (validated.has(session)) return
    const registered = new Set(ctx.llm.listProviders().map(provider => provider.id))
    const missing = [config.premium.provider, config.local.provider]
      .filter(provider => !registered.has(provider))
    if (missing.length > 0) {
      throw new Error(`hybrid-coder: no registered LLM adapter for route(s) ${missing.join(', ')}`)
    }
    validated.add(session)
  }

  const disposeRequest = ctx.on('agent/request', async (payload, next): Promise<LlmCallConfig> => {
    const seed = await next()
    const { agent, turn, step } = payload
    ensureProviders(agent.session)
    const state = foldHybrid(agent.session.events, config)
    const decision = resolveRoute(state, config)
    if (decision.recover) {
      agent.session.append('hybrid/route', { to: 'local', reason: 'recovered', turn, step })
    }
    const target = routeTarget(config, decision.route)
    const { reasoningEffort: _inherited, ...withoutInherited } = seed
    if (decision.route === 'premium') {
      return {
        ...withoutInherited,
        ...target,
        ...config.premium.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(config.premium.reasoningEffort) },
      }
    }
    return { ...withoutInherited, ...target }
  })

  const disposeRequestError = ctx.on(
    'agent/request-error',
    async (payload, next): Promise<RequestErrorAction> => {
      const { agent, turn, step, provider, failure } = payload
      if (provider === config.local.provider && TRANSPORT_FAILURE_CODES.has(failure.code)) {
        agent.session.append('hybrid/route', { to: 'premium', reason: 'request-failure', turn, step })
        return { kind: 'retry' }
      }
      return next()
    },
  )

  const disposePostExecute = ctx.on(
    'tools/post-execute',
    async (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next) => {
      const decision = await next()
      const agent = exec.agent
      if (agent === undefined) return decision
      const state = foldHybrid(agent.session.events, config)
      // Only local-serving steps accumulate a failure streak.
      if (effectiveRoute(state) === 'local') {
        const outcome = classifyToolResult(result)
        const projected = withToolOutcome(state, outcome)
        const position = openTurnStep(agent.session.events)
        if (outcome === 'failure'
          && position !== undefined
          && projected.consecutiveLocalFailures >= config.escalation.failureThreshold) {
          agent.session.append('hybrid/route', {
            to: 'premium',
            reason: 'tool-failures',
            turn: position.turn,
            step: position.step,
          })
          const failures = recentFailures(agent.session.events, {
            name: exec.name,
            message: result.isError ? result.error.message : '',
          }, config.escalation.failureThreshold + 2)
          agent.inject(createUserMessage({
            source: { kind: 'plugin', plugin: PLUGIN_SOURCE },
            content: [{ type: 'text', text: buildEscalationGuidance(failures) }],
          }))
        }
      }
      return decision
    },
  )

  const disposeAssemble = ctx.on(
    'system-prompt/assemble',
    async (_assembly: PromptAssembly, assembleCtx, next): Promise<PromptAssembly> => {
      const assembled = await next()
      const agent: Agent | undefined = assembleCtx.agent
      if (agent === undefined) return assembled
      const state = foldHybrid(agent.session.events, config)
      const { route } = resolveRoute(state, config)
      const target = routeTarget(config, route)
      return {
        ...assembled,
        variables: { ...assembled.variables, provider: target.provider, model: target.model },
      }
    },
  )

  ctx.effect(() => () => {
    disposeRequest()
    disposeRequestError()
    disposePostExecute()
    disposeAssemble()
  }, 'hybrid-coder: dispose routing listeners')
}
