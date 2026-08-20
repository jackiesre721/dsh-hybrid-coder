import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionEventMap, SessionEventType } from '@deepseek-ai/dsh-session'
import { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import {
  classifyToolResult,
  createHybridFoldState,
  effectiveRoute,
  foldHybrid,
  foldHybridEvent,
} from '../src/fold.ts'
import type { RouteReason, RouteKind } from '../src/types.ts'

const PREMIUM = 'premium-provider'
const LOCAL = 'local-provider'
const CONFIG = { premium: { provider: PREMIUM } }

function event<T extends SessionEventType>(type: T, data: SessionEventMap[T], seq: number): SessionEvent<T> {
  return { type, data, seq, time: seq } as SessionEvent<T>
}

function route(to: RouteKind, reason: RouteReason, turn: number, step: number, seq: number): SessionEvent<'hybrid/route'> {
  return event('hybrid/route', { to, reason, turn, step }, seq)
}

function turnStart(turn: number, seq: number): SessionEvent<'turn/start'> {
  return event('turn/start', { turn }, seq)
}

function stepStart(turn: number, step: number, seq: number): SessionEvent<'step/start'> {
  return event('step/start', { turn, step }, seq)
}

function stepEnd(turn: number, step: number, seq: number): SessionEvent<'step/end'> {
  return event('step/end', { turn, step }, seq)
}

function assistant(
  turn: number,
  step: number,
  provider: string,
  seq: number,
): SessionEvent<'assistant/message'> {
  return event('assistant/message', {
    turn,
    step,
    message: { source: { provider }, content: [] } as never,
  }, seq)
}

function toolResult(
  turn: number,
  step: number,
  options: { error?: { name: string; code: string }; ok?: true; plainError?: true },
  seq: number,
): SessionEvent<'tool/result'> {
  const callId = `call-${seq}`
  // The durable message carries the always-persisted `isError` on its single
  // tool-result block; the optional `error` is only the machine identity.
  // `plainError` models a body throwing `new Error()`: isError without a code.
  return event('tool/result', {
    turn,
    step,
    message: {
      source: { kind: 'tool', callId },
      content: [{
        type: 'tool-result',
        toolCallId: callId,
        content: [],
        isError: options.error !== undefined || options.plainError === true,
      }],
    } as never,
    ...options.error === undefined ? {} : { error: options.error },
  }, seq)
}

function error(name: string, code: string): { name: string; code: string } {
  return { name, code }
}

describe('hybrid-coder fold', () => {
  it('starts from a neutral state', () => {
    expect(createHybridFoldState()).toEqual({
      planActive: false,
      escalated: false,
      consecutiveLocalFailures: 0,
      cleanPremiumSteps: 0,
      openStep: undefined,
    })
  })

  it('routes to local by default and premium while planning or escalated', () => {
    const fresh = createHybridFoldState()
    expect(effectiveRoute(fresh)).toBe('local')

    const planning = { ...fresh, planActive: true }
    expect(effectiveRoute(planning)).toBe('premium')

    const escalated = { ...fresh, escalated: true }
    expect(effectiveRoute(escalated)).toBe('premium')
  })

  it('classifies tool outcomes, excluding cancellation from the failure streak', () => {
    expect(classifyToolResult({ isError: false })).toBe('ok')
    expect(classifyToolResult({ isError: true, error: { info: { code: TOOL_ABORTED } } })).toBe('aborted')
    expect(classifyToolResult({ isError: true, error: { info: { code: TOOL_ABORTED_BEFORE_DISPATCH } } }))
      .toBe('aborted')
    expect(classifyToolResult({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })).toBe('failure')
    expect(classifyToolResult({ isError: true })).toBe('failure')
  })

  it('tracks plan mode from the last plan/mode event', () => {
    const state = foldHybrid([
      event('plan/mode', { active: true }, 0),
      event('plan/mode', { active: false }, 1),
    ], CONFIG)
    expect(state.planActive).toBe(false)
    expect(foldHybrid([event('plan/mode', { active: true }, 0)], CONFIG).planActive).toBe(true)
  })

  it('sets and clears the escalation latch, resetting the clean streak either way', () => {
    const state = createHybridFoldState()
    state.cleanPremiumSteps = 3
    foldHybridEvent(state, route('premium', 'tool-failures', 1, 1, 0), CONFIG)
    expect(state.escalated).toBe(true)
    expect(state.cleanPremiumSteps).toBe(0)

    state.cleanPremiumSteps = 2
    foldHybridEvent(state, route('local', 'recovered', 1, 2, 1), CONFIG)
    expect(state.escalated).toBe(false)
    expect(state.cleanPremiumSteps).toBe(0)
  })

  it('resets the per-turn failure streak at each turn boundary', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      toolResult(1, 1, { error: error('boom', 'E1') }, 2),
      turnStart(2, 3),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(0)
  })

  it('opens a step with neutral facts and records its assistant provider', () => {
    const state = createHybridFoldState()
    foldHybridEvent(state, stepStart(1, 1, 0), CONFIG)
    expect(state.openStep).toEqual({
      turn: 1,
      step: 1,
      provider: undefined,
      hadAssistant: false,
      hadError: false,
    })
    foldHybridEvent(state, assistant(1, 1, LOCAL, 1), CONFIG)
    expect(state.openStep).toMatchObject({ hadAssistant: true, provider: LOCAL })
    // A message for a different step is ignored.
    foldHybridEvent(state, assistant(1, 2, PREMIUM, 2), CONFIG)
    expect(state.openStep).toMatchObject({ provider: LOCAL })
    // A message with no open step is ignored.
    const bare = createHybridFoldState()
    foldHybridEvent(bare, assistant(1, 1, LOCAL, 0), CONFIG)
    expect(bare.openStep).toBeUndefined()
  })

  it('accumulates local failures from error tool results and resets on success', () => {
    const state = createHybridFoldState()
    foldHybridEvent(state, turnStart(1, 0), CONFIG)
    foldHybridEvent(state, stepStart(1, 1, 1), CONFIG)
    foldHybridEvent(state, toolResult(1, 1, { error: error('boom', 'E1') }, 2), CONFIG)
    expect(state.consecutiveLocalFailures).toBe(1)
    expect(state.openStep?.hadError).toBe(true)
    foldHybridEvent(state, toolResult(1, 1, { ok: true }, 3), CONFIG)
    expect(state.consecutiveLocalFailures).toBe(0)
  })

  it('counts a plain Error throw (no machine identity) as a local failure', () => {
    // A tool body throwing `new Error()` materializes an isError result whose
    // session event carries NO `error` identity (only HarnessError does). The
    // fold must still count it via the message block's always-persisted flag.
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      toolResult(1, 1, { plainError: true }, 2),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(1)
    expect(state.openStep?.hadError).toBe(true)
  })

  it('excludes cancelled tool results from the streak but still marks the step', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      toolResult(1, 1, { error: error('aborted', TOOL_ABORTED) }, 2),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(0)
    expect(state.openStep?.hadError).toBe(true)

    const beforeDispatch = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      toolResult(1, 1, { error: error('aborted', TOOL_ABORTED_BEFORE_DISPATCH) }, 2),
    ], CONFIG)
    expect(beforeDispatch.consecutiveLocalFailures).toBe(0)
  })

  it('does not count local failures while the premium route is serving', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      route('premium', 'request-failure', 1, 1, 2),
      toolResult(1, 1, { error: error('boom', 'E1') }, 3),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(0)
  })

  it('counts failures even for tool results outside the open step', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      stepEnd(1, 1, 2),
      toolResult(1, 1, { error: error('boom', 'E1') }, 3),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(1)
    expect(state.openStep).toBeUndefined()
  })

  it('resets the failure streak on a local success even outside the open step', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      toolResult(1, 1, { error: error('boom', 'E1') }, 2),
      toolResult(1, 1, { ok: true }, 3),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(0)
  })

  it('keeps the streak untouched for premium-route successes', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      route('premium', 'tool-failures', 1, 1, 2),
      toolResult(1, 1, { ok: true }, 3),
    ], CONFIG)
    expect(state.consecutiveLocalFailures).toBe(0)
  })

  it('counts a clean premium step at step/end', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      route('premium', 'tool-failures', 1, 1, 2),
      assistant(1, 1, PREMIUM, 3),
      stepEnd(1, 1, 4),
    ], CONFIG)
    expect(state.cleanPremiumSteps).toBe(1)
    expect(state.openStep).toBeUndefined()
  })

  it('does not count a premium step with a failed tool as clean', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      route('premium', 'tool-failures', 1, 1, 2),
      assistant(1, 1, PREMIUM, 3),
      toolResult(1, 1, { error: error('boom', 'E1') }, 4),
      stepEnd(1, 1, 5),
    ], CONFIG)
    expect(state.cleanPremiumSteps).toBe(0)
  })

  it('breaks the clean premium streak on a local-served step', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      route('premium', 'tool-failures', 1, 1, 2),
      assistant(1, 1, PREMIUM, 3),
      stepEnd(1, 1, 4),
      stepStart(1, 2, 5),
      route('local', 'recovered', 1, 2, 6),
      assistant(1, 2, LOCAL, 7),
      stepEnd(1, 2, 8),
    ], CONFIG)
    expect(state.cleanPremiumSteps).toBe(0)
  })

  it('clears the open step on a step/end for a different step without counting', () => {
    const state = foldHybrid([
      turnStart(1, 0),
      stepStart(1, 1, 1),
      assistant(1, 1, PREMIUM, 2),
      stepEnd(1, 2, 3),
    ], CONFIG)
    expect(state.openStep).toBeUndefined()
    expect(state.cleanPremiumSteps).toBe(0)
  })

  it('ignores unrelated events and a step/end with no open step', () => {
    const state = createHybridFoldState()
    foldHybridEvent(state, event('user/message', { turn: 1, content: [] } as never, 0), CONFIG)
    foldHybridEvent(state, stepEnd(1, 1, 1), CONFIG)
    expect(state).toEqual(createHybridFoldState())
  })

  it('folds a full escalation, recovery, and de-escalation lifecycle', () => {
    const state = foldHybrid([
      // Turn 1: two local failures escalate.
      turnStart(1, 0),
      stepStart(1, 1, 1),
      assistant(1, 1, LOCAL, 2),
      toolResult(1, 1, { error: error('boom', 'E1') }, 3),
      stepEnd(1, 1, 4),
      stepStart(1, 2, 5),
      assistant(1, 2, LOCAL, 6),
      toolResult(1, 2, { error: error('boom', 'E2') }, 7),
      stepEnd(1, 2, 8),
      route('premium', 'tool-failures', 1, 2, 9),
      // Turn 1 premium rescue step is clean.
      stepStart(1, 3, 10),
      assistant(1, 3, PREMIUM, 11),
      stepEnd(1, 3, 12),
      // Turn 2 stays premium for one more clean step, then recovers.
      turnStart(2, 13),
      stepStart(2, 1, 14),
      assistant(2, 1, PREMIUM, 15),
      stepEnd(2, 1, 16),
      route('local', 'recovered', 2, 1, 17),
    ], CONFIG)
    expect(state.escalated).toBe(false)
    expect(state.cleanPremiumSteps).toBe(0)
  })
})
