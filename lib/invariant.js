import { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH } from "@deepseek-ai/dsh-tools";
//#region lib/types/fold.js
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
/** Tool outcomes that do not indicate a model-capability failure. */
const ABORTED_CODES = new Set([TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH]);
/** Fresh state before any event is folded. */
function createHybridFoldState() {
	return {
		planActive: false,
		escalated: false,
		consecutiveLocalFailures: 0,
		cleanPremiumSteps: 0,
		openStep: void 0
	};
}
/**
* The route in force given folded state: premium while planning or escalated,
* otherwise local.
* @param state - folded router state.
* @returns the selected route kind.
*/
function effectiveRoute(state) {
	return state.escalated || state.planActive ? "premium" : "local";
}
/**
* Fold one event into mutable state. Exposed for the invariant companion,
* which folds the committed prefix before applying a candidate event.
* @param state - state mutated in place.
* @param event - durable session event to apply.
* @param config - router configuration naming the premium provider.
*/
function foldHybridEvent(state, event, config) {
	switch (event.type) {
		case "plan/mode":
			state.planActive = event.data.active;
			break;
		case "hybrid/route":
			if (event.data.to === "premium") {
				state.escalated = true;
				state.cleanPremiumSteps = 0;
			} else {
				state.escalated = false;
				state.cleanPremiumSteps = 0;
			}
			break;
		case "turn/start":
			state.consecutiveLocalFailures = 0;
			break;
		case "step/start":
			state.openStep = {
				turn: event.data.turn,
				step: event.data.step,
				provider: void 0,
				hadAssistant: false,
				hadError: false
			};
			break;
		case "assistant/message": {
			const open = state.openStep;
			if (open !== void 0 && open.turn === event.data.turn && open.step === event.data.step) {
				open.hadAssistant = true;
				open.provider = event.data.message.source.provider;
			}
			break;
		}
		case "tool/result": {
			const open = state.openStep;
			const inOpenStep = open !== void 0 && open.turn === event.data.turn && open.step === event.data.step;
			if (event.data.message.content[0].isError === true) {
				if (inOpenStep) open.hadError = true;
				if (effectiveRoute(state) === "local" && !ABORTED_CODES.has(event.data.error?.code ?? "")) state.consecutiveLocalFailures += 1;
			} else if (effectiveRoute(state) === "local") state.consecutiveLocalFailures = 0;
			break;
		}
		case "step/end": {
			const open = state.openStep;
			if (open !== void 0 && open.turn === event.data.turn && open.step === event.data.step) {
				if (open.hadAssistant && open.provider === config.premium.provider && !open.hadError) state.cleanPremiumSteps += 1;
				else if (open.provider !== config.premium.provider) state.cleanPremiumSteps = 0;
			}
			state.openStep = void 0;
			break;
		}
		default: break;
	}
}
//#endregion
//#region lib/types/invariant.js
/**
* Package-owned relational checks for durable `hybrid/route` events: payload
* shape, turn/step ownership, and legal transitions.
*
* @module @richie.liu/dsh-hybrid-coder/invariant
*/
const PACKAGE_NAME = "@richie.liu/dsh-hybrid-coder";
/** Cordis companion plugin name. */
const name = "hybrid-coder-invariant";
/** Invariant registry required by the companion. */
const inject = ["invariants"];
const PREMIUM_REASONS = new Set(["tool-failures", "request-failure"]);
/** Throw when a candidate `hybrid/route` event violates the stream. */
function validateCandidate(committed, candidate) {
	const data = candidate.data;
	if (data.to !== "premium" && data.to !== "local") throw new Error(`hybrid/route at seq ${candidate.seq} has invalid "to": ${String(data.to)}`);
	if (data.to === "premium" && !PREMIUM_REASONS.has(data.reason)) throw new Error(`hybrid/route at seq ${candidate.seq} uses reason "${data.reason}" with to "premium"`);
	if (data.to === "local" && data.reason !== "recovered") throw new Error(`hybrid/route at seq ${candidate.seq} uses reason "${data.reason}" with to "local"`);
	let openTurn;
	let openStep;
	for (const event of committed) if (event.type === "turn/start") openTurn = event.data.turn;
	else if (event.type === "turn/end") {
		openTurn = void 0;
		openStep = void 0;
	} else if (event.type === "step/start") openStep = event.data.step;
	else if (event.type === "step/end") openStep = void 0;
	if (openTurn === void 0 || openStep === void 0) throw new Error(`hybrid/route at seq ${candidate.seq} is outside an open step`);
	if (data.turn !== openTurn || data.step !== openStep) throw new Error(`hybrid/route at seq ${candidate.seq} targets turn ${data.turn}/step ${data.step}, but turn ${openTurn}/step ${openStep} is open`);
	const state = createHybridFoldState();
	for (const event of committed) if (event.type === "hybrid/route" || event.type === "plan/mode" || event.type === "turn/start" || event.type === "turn/end" || event.type === "step/start" || event.type === "step/end" || event.type === "assistant/message" || event.type === "tool/result") foldHybridEvent(state, event, { premium: { provider: "" } });
	if (data.to === "premium" && state.escalated) throw new Error(`hybrid/route at seq ${candidate.seq} escalates while the premium latch is already set`);
	if (data.to === "local" && !state.escalated) throw new Error(`hybrid/route at seq ${candidate.seq} recovers to local while the premium latch is not set`);
}
const isHybridEvent = (event) => event.type === "hybrid/route";
/** Validate candidate hybrid events against the committed prefix before append. */
const install = Object.assign((ctx, fail) => {
	ctx.on("internal/dispatch", (_mode, eventName, args) => {
		if (eventName !== "session/event") return;
		const [session, event] = args;
		if (!isHybridEvent(event)) return;
		try {
			validateCandidate(session.events, event);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			fail(`session event ${event.seq} violates the hybrid-coder stream: ${message}`);
		}
	}, { global: true });
}, { inject: ["sessions"] });
/** Register the package invariant companion. */
const apply = (ctx) => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install));
//#endregion
export { apply, inject, name };
