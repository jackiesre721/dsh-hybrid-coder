import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantService from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import * as HybridInvariant from '../src/invariant.ts'

const PACKAGE_NAME = '@richie.liu/dsh-hybrid-coder'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantService, { enabled: true })
  await ctx.plugin(HybridInvariant)
  return ctx
}

/** A session with turn 1 / step 1 open, ready for a route event. */
async function openStep(ctx: Context, id: string): Promise<Session> {
  const session = ctx.sessions.create(SessionId(id))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  return session
}

const invariant = expect.objectContaining({
  code: 'INVARIANT',
  packageName: PACKAGE_NAME,
}) as { code: string; packageName: string }

describe('hybrid-coder stream invariant', () => {
  it('accepts a legal escalation and recovery in one step', async () => {
    const ctx = await setup()
    const session = await openStep(ctx, 'hybrid-invariant-legal')
    expect(() => {
      session.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 1, step: 1 })
    }).not.toThrow()
    expect(() => {
      session.append('hybrid/route', { to: 'local', reason: 'recovered', turn: 1, step: 1 })
    }).not.toThrow()
    expect(session.events.filter(event => event.type === 'hybrid/route')).toHaveLength(2)
  })

  it('rejects a route kind that is neither premium nor local', async () => {
    const ctx = await setup()
    const session = await openStep(ctx, 'hybrid-invariant-kind')
    expect(() => {
      session.append('hybrid/route', { to: 'other', reason: 'tool-failures', turn: 1, step: 1 } as never)
    }).toThrow(invariant)
    expect(session.events.filter(event => event.type === 'hybrid/route')).toHaveLength(0)
  })

  it('rejects premium transitions with a non-premium reason', async () => {
    const ctx = await setup()
    for (const reason of ['recovered', 'mystery']) {
      const session = await openStep(ctx, `hybrid-invariant-reason-${reason}`)
      expect(() => {
        session.append('hybrid/route', { to: 'premium', reason, turn: 1, step: 1 } as never)
      }).toThrow(invariant)
      expect(session.events.filter(event => event.type === 'hybrid/route')).toHaveLength(0)
    }
  })

  it('rejects local transitions with any reason other than recovered', async () => {
    const ctx = await setup()
    const session = await openStep(ctx, 'hybrid-invariant-local-reason')
    expect(() => {
      session.append('hybrid/route', { to: 'local', reason: 'tool-failures', turn: 1, step: 1 } as never)
    }).toThrow(invariant)
  })

  it('rejects a route event outside an open step', async () => {
    const ctx = await setup()
    const bare = ctx.sessions.create(SessionId('hybrid-invariant-bare'))
    expect(() => {
      bare.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 1, step: 1 })
    }).toThrow(invariant)
    expect(bare.events).toEqual([])

    const closed = ctx.sessions.create(SessionId('hybrid-invariant-closed'))
    closed.append('turn/start', { turn: 1 })
    closed.append('step/start', { turn: 1, step: 1 })
    closed.append('step/end', { turn: 1, step: 1 })
    expect(() => {
      closed.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 1, step: 1 })
    }).toThrow(invariant)
  })

  it('rejects a route event targeting a turn/step that is not open', async () => {
    const ctx = await setup()
    const session = await openStep(ctx, 'hybrid-invariant-mismatch')
    expect(() => {
      session.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 1, step: 2 })
    }).toThrow(invariant)
    expect(() => {
      session.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 2, step: 1 })
    }).toThrow(invariant)
  })

  it('rejects escalation while the premium latch is already set', async () => {
    const ctx = await setup()
    const session = await openStep(ctx, 'hybrid-invariant-double')
    session.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 1, step: 1 })
    expect(() => {
      session.append('hybrid/route', { to: 'premium', reason: 'request-failure', turn: 1, step: 1 })
    }).toThrow(invariant)
  })

  it('rejects recovery to local while the premium latch is not set', async () => {
    const ctx = await setup()
    const session = await openStep(ctx, 'hybrid-invariant-unset')
    expect(() => {
      session.append('hybrid/route', { to: 'local', reason: 'recovered', turn: 1, step: 1 })
    }).toThrow(invariant)
  })

  it('folds plan-mode and tool activity before judging latch transitions', async () => {
    const ctx = await setup()
    // Plan mode does not set the latch, so a plain recovery is still illegal.
    const session = ctx.sessions.create(SessionId('hybrid-invariant-plan'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('plan/mode', { active: true })
    expect(() => {
      session.append('hybrid/route', { to: 'local', reason: 'recovered', turn: 1, step: 1 })
    }).toThrow(invariant)
    // ...but escalation is legal on top of plan mode.
    session.append('hybrid/route', { to: 'premium', reason: 'tool-failures', turn: 1, step: 1 })
    expect(session.events.filter(event => event.type === 'hybrid/route')).toHaveLength(1)
  })

  it('leaves non-route session events untouched', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('hybrid-invariant-other'))
    expect(() => {
      session.append('plan/mode', { active: true })
    }).not.toThrow()
    expect(session.events).toHaveLength(1)
  })
})
