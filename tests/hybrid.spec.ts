import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import InvariantService from '@deepseek-ai/dsh-invariants'
import { createUserMessage, LlmError, ReasoningEffortId, type LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import * as HybridCoder from '../src/index.ts'
import * as HybridInvariant from '../src/invariant.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const PREMIUM = { provider: 'premium', model: 'premium-model' }
const LOCAL = { provider: 'local', model: 'local-model' }

/** Default deployment config; override per test. */
function config(overrides: {
  premium?: Partial<HybridCoder.Config['premium']>
  local?: Partial<HybridCoder.Config['local']>
  escalation?: Partial<HybridCoder.Config['escalation']>
} = {}): HybridCoder.Config {
  return {
    premium: { ...PREMIUM, ...overrides.premium },
    local: { ...LOCAL, ...overrides.local },
    escalation: {
      failureThreshold: 2,
      premiumStepsBeforeDeescalation: 2,
      ...overrides.escalation,
    },
  }
}

/** One step of a MockAdapter script that fails the request with a transport-level code. */
function fail(message: string, code: string): () => never {
  return () => {
    throw new LlmError(message, code)
  }
}

/**
 * Mount the routing plugin over a live agent loop. The invariant companion is
 * mounted too, so every route transition the plugin itself appends is
 * re-validated against the committed stream.
 */
async function setup(
  script: ConstructorParameters<typeof MockAdapter>[0],
  pluginConfig: HybridCoder.Config = config(),
  options: { registered?: string[]; reasoning?: LlmModelReasoningInfo } = {},
): Promise<{ ctx: Context; agent: Agent; adapter: MockAdapter }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(InvariantService, { enabled: true })
  await ctx.plugin(HybridInvariant)
  await ctx.plugin(HybridCoder, pluginConfig)
  const adapter = new MockAdapter(script, options.reasoning)
  ctx.llm.registerAdapter(options.registered ?? ['premium', 'local'], adapter)
  const agent = ctx.agentLoop.create(SessionId('hybrid'), { provider: LOCAL.provider, model: LOCAL.model })
  return { ctx, agent, adapter }
}

/** The provider/model every request was actually dispatched with. */
function requests(adapter: MockAdapter): { provider: string; model: string; reasoningEffort?: string }[] {
  return adapter.requests.map(request => ({
    provider: request.provider,
    model: request.model,
    ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
  }))
}

/** Durable route transitions appended to the session. */
function routeEvents(agent: Agent): { to: string; reason: string; turn: number; step: number }[] {
  return agent.session.events
    .filter((event): event is SessionEvent<'hybrid/route'> => event.type === 'hybrid/route')
    .map(event => event.data)
}

function go(agent: Agent): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
}

describe('hybrid-coder plugin', () => {
  it('rejects deployment config that is not a safe escalation threshold or a distinct route pair', async () => {
    // The plugin's runtime schema enforces safe thresholds at mount, before
    // apply() runs: below the minimum, and off the integer step.
    for (const escalation of [{ failureThreshold: 0 }, { premiumStepsBeforeDeescalation: 0 }]) {
      await expect(setup([], config({ escalation }))).rejects.toThrow(/expected number >= 1/)
    }
    await expect(setup([], config({ escalation: { failureThreshold: 1.5 } }))).rejects
      .toThrow(/expected number multiple of 1/)
    // Route distinctness is a deployment invariant the schema cannot express.
    await expect(setup([], config({ premium: { provider: 'local', model: 'local-model' } }))).rejects
      .toThrow(/premium and local routes must differ/)
  })

  it('routes ordinary steps to the local model and syncs prompt identity', async () => {
    const { ctx, agent, adapter } = await setup([textResponse('local answer')])
    const assembled: { provider?: string | undefined; model?: string | undefined }[] = []
    ctx.on('system-prompt/assemble', async (_assembly, _assembleCtx, next) => {
      const result = await next()
      assembled.push({ provider: result.variables['provider'], model: result.variables['model'] })
      return result
    })

    go(agent)
    await agent.whenIdle()

    expect(requests(adapter)).toEqual([{ provider: 'local', model: 'local-model' }])
    expect(assembled).toEqual([{ provider: 'local', model: 'local-model' }])
    expect(routeEvents(agent)).toEqual([])
    expect(agent.session.events.find(event => event.type === 'turn/end')?.data).toMatchObject({
      turn: 1,
      reason: { kind: 'completed' },
    })
  })

  it('escalates to premium after consecutive local tool failures, injects guidance, then recovers', async () => {
    const { ctx, agent, adapter } = await setup([
      toolCallResponse('c1', 'boom', {}),
      toolCallResponse('c2', 'boom', {}),
      toolCallResponse('c3', 'echo', {}),
      toolCallResponse('c4', 'echo', {}),
      textResponse('final local answer'),
    ], config({ premium: { ...PREMIUM, reasoningEffort: 'high' } }), {
      // The premium route must advertise the effort the config requests. No
      // default: the adapter must not inject the effort into local requests.
      reasoning: {
        efforts: [{ id: ReasoningEffortId('high'), name: 'high' }],
      },
    })
    ctx.tools.register(defineContentToolFixture({
      name: 'boom',
      description: 'always fails',
      parameters: {},
      async execute() { throw new Error('boom') },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'echoes its arguments',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ok' }] },
    }))

    go(agent)
    await agent.whenIdle()

    // Local lost twice in a row, premium rescued two clean steps, then local recovered.
    expect(requests(adapter)).toEqual([
      { provider: 'local', model: 'local-model' },
      { provider: 'local', model: 'local-model' },
      { provider: 'premium', model: 'premium-model', reasoningEffort: 'high' },
      { provider: 'premium', model: 'premium-model', reasoningEffort: 'high' },
      { provider: 'local', model: 'local-model' },
    ])
    expect(routeEvents(agent)).toEqual([
      { to: 'premium', reason: 'tool-failures', turn: 1, step: 2 },
      { to: 'local', reason: 'recovered', turn: 1, step: 5 },
    ])
    // The escalated premium request carried the failure guidance as a user message.
    expect(JSON.stringify(adapter.requests[2]!.messages)).toContain('Recent failed tool calls:')
    expect(JSON.stringify(adapter.requests[2]!.messages)).toContain('Error: boom')
    const guidance = agent.session.events
      .find(event => event.type === 'user/message' && event.data.source.kind === 'plugin')
    expect(guidance).toBeDefined()
    expect(JSON.stringify(guidance?.data)).toContain('Recent failed tool calls:')
  }, 15_000)

  it('latch fires once: a failing premium step does not escalate again while escalated', async () => {
    const { ctx, agent, adapter } = await setup([
      toolCallResponse('c1', 'boom', {}),
      toolCallResponse('c2', 'boom', {}),
      toolCallResponse('c3', 'boom', {}),
      textResponse('premium settles'),
    ])
    ctx.tools.register(defineContentToolFixture({
      name: 'boom',
      description: 'always fails',
      parameters: {},
      async execute() { throw new Error('boom') },
    }))

    go(agent)
    await agent.whenIdle()

    // The third failure belongs to premium: it must not re-escalate.
    expect(requests(adapter).map(request => request.provider)).toEqual(['local', 'local', 'premium', 'premium'])
    expect(routeEvents(agent)).toEqual([
      { to: 'premium', reason: 'tool-failures', turn: 1, step: 2 },
    ])
  }, 15_000)

  it('falls back to premium on a local transport failure and retries the same step', async () => {
    const { ctx, agent, adapter } = await setup([
      fail('transport down', 'TRANSPORT'),
      toolCallResponse('c2', 'echo', {}),
      toolCallResponse('c3', 'echo', {}),
      textResponse('local again'),
    ])
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'echoes its arguments',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ok' }] },
    }))

    go(agent)
    await agent.whenIdle()

    expect(requests(adapter).map(request => request.provider)).toEqual(['local', 'premium', 'premium', 'local'])
    expect(routeEvents(agent)).toEqual([
      { to: 'premium', reason: 'request-failure', turn: 1, step: 1 },
      { to: 'local', reason: 'recovered', turn: 1, step: 3 },
    ])
    expect(agent.session.events.filter(event => event.type === 'turn/start')).toHaveLength(1)
  }, 15_000)

  it('does not fall back on a non-transport local failure', async () => {
    const { ctx, agent, adapter } = await setup([
      fail('rate limited', 'RATE_LIMIT'),
      textResponse('local answer'),
    ])
    const seen: { provider: string; code: string }[] = []
    ctx.on('agent/request-error', async ({ agent: subject, provider, failure }, next) => {
      if (subject === agent) seen.push({ provider, code: failure.code })
      return next()
    })

    go(agent)
    await agent.whenIdle()

    expect(seen).toEqual([{ provider: 'local', code: 'RATE_LIMIT' }])
    expect(routeEvents(agent)).toEqual([])
    expect(requests(adapter).map(request => request.provider)).toEqual(['local'])
  }, 15_000)

  it('routes planning steps to premium without latching the escalation', async () => {
    const { agent, adapter } = await setup([
      textResponse('plan'),
      textResponse('implement'),
    ])
    agent.session.append('plan/mode', { active: true })
    go(agent)
    await agent.whenIdle()
    agent.session.append('plan/mode', { active: false })
    go(agent)
    await agent.whenIdle()

    expect(requests(adapter).map(request => request.provider)).toEqual(['premium', 'local'])
    expect(routeEvents(agent)).toEqual([])
  }, 15_000)

  it('fails the first request when a configured route has no registered adapter', async () => {
    const { agent, adapter } = await setup([textResponse('never')], config(), { registered: ['local'] })
    go(agent)
    await agent.whenIdle()

    expect(adapter.requests).toEqual([])
    const turnEnd = agent.session.events.find(event => event.type === 'turn/end')?.data
    expect(turnEnd).toMatchObject({ turn: 1, reason: { kind: 'error' } })
    expect(JSON.stringify(turnEnd)).toContain('no registered LLM adapter for route(s) premium')
  }, 15_000)
})
