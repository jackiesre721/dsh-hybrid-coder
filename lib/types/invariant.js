/**
 * Package-owned relational checks for durable `hybrid/route` events: payload
 * shape, turn/step ownership, and legal transitions.
 *
 * @module @richie.liu/dsh-hybrid-coder/invariant
 */
import { createHybridFoldState, foldHybridEvent } from "./fold.js";
const PACKAGE_NAME = '@richie.liu/dsh-hybrid-coder';
/** Cordis companion plugin name. */
export const name = 'hybrid-coder-invariant';
/** Invariant registry required by the companion. */
export const inject = ['invariants'];
const PREMIUM_REASONS = new Set(['tool-failures', 'request-failure']);
/** Throw when a candidate `hybrid/route` event violates the stream. */
function validateCandidate(committed, candidate) {
    const data = candidate.data;
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- defensive: the persisted payload is untrusted, not the declared union
    if (data.to !== 'premium' && data.to !== 'local') {
        throw new Error(`hybrid/route at seq ${candidate.seq} has invalid "to": ${String(data.to)}`);
    }
    if (data.to === 'premium' && !PREMIUM_REASONS.has(data.reason)) {
        throw new Error(`hybrid/route at seq ${candidate.seq} uses reason "${data.reason}" with to "premium"`);
    }
    if (data.to === 'local' && data.reason !== 'recovered') {
        throw new Error(`hybrid/route at seq ${candidate.seq} uses reason "${data.reason}" with to "local"`);
    }
    // The event must belong to the turn/step open at its sequence position.
    let openTurn;
    let openStep;
    for (const event of committed) {
        if (event.type === 'turn/start')
            openTurn = event.data.turn;
        else if (event.type === 'turn/end') {
            openTurn = undefined;
            openStep = undefined;
        }
        else if (event.type === 'step/start')
            openStep = event.data.step;
        else if (event.type === 'step/end')
            openStep = undefined;
    }
    if (openTurn === undefined || openStep === undefined) {
        throw new Error(`hybrid/route at seq ${candidate.seq} is outside an open step`);
    }
    if (data.turn !== openTurn || data.step !== openStep) {
        throw new Error(`hybrid/route at seq ${candidate.seq} targets turn ${data.turn}/step ${data.step}, but turn ${openTurn}/step ${openStep} is open`);
    }
    // Legal latch transition, folded over every earlier event including any
    // prior hybrid/route events.
    const state = createHybridFoldState();
    for (const event of committed) {
        if (event.type === 'hybrid/route' || event.type === 'plan/mode'
            || event.type === 'turn/start' || event.type === 'turn/end'
            || event.type === 'step/start' || event.type === 'step/end'
            || event.type === 'assistant/message' || event.type === 'tool/result') {
            foldHybridEvent(state, event, { premium: { provider: '' } });
        }
    }
    if (data.to === 'premium' && state.escalated) {
        throw new Error(`hybrid/route at seq ${candidate.seq} escalates while the premium latch is already set`);
    }
    if (data.to === 'local' && !state.escalated) {
        throw new Error(`hybrid/route at seq ${candidate.seq} recovers to local while the premium latch is not set`);
    }
}
const isHybridEvent = (event) => event.type === 'hybrid/route';
/** Validate candidate hybrid events against the committed prefix before append. */
const install = Object.assign((ctx, fail) => {
    ctx.on('internal/dispatch', (_mode, eventName, args) => {
        if (eventName !== 'session/event')
            return;
        const [session, event] = args;
        if (!isHybridEvent(event))
            return;
        try {
            validateCandidate(session.events, event);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            fail(`session event ${event.seq} violates the hybrid-coder stream: ${message}`);
        }
    }, { global: true });
}, { inject: ['sessions'] });
/** Register the package invariant companion. */
export const apply = (ctx) => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install));
//# sourceMappingURL=invariant.js.map