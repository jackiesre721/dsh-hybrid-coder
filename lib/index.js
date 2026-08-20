import z from "@deepseek-ai/schemastery";
import { ReasoningEffortId, createUserMessage } from "@deepseek-ai/dsh-llm";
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
* Classify one tool execution result for the local failure streak.
* @param result - a normalized tool execution outcome.
* @returns `failure` for a model-attributable error, `aborted` for
*   cancellation results (excluded from the streak), or `ok`.
*/
function classifyToolResult(result) {
	if (!result.isError) return "ok";
	const code = result.error?.info?.code;
	if (code !== void 0 && ABORTED_CODES.has(code)) return "aborted";
	return "failure";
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
/**
* Fold every event into fresh state.
* @param events - durable session events in order.
* @param config - router configuration naming the premium provider.
* @returns the resulting state.
*/
function foldHybrid(events, config) {
	const state = createHybridFoldState();
	for (const event of events) foldHybridEvent(state, event, config);
	return state;
}
//#endregion
//#region lib/types/guidance.js
/**
* Builds the bounded model-facing escalation guidance appended after a local
* tool-failure streak triggers escalation.
*
* @module @richie.liu/dsh-hybrid-coder/guidance
*/
const FRAMEWORK_TEXT = "The previous model made repeated failed tool calls. A stronger model is now handling the session. Diagnose the failure from the trajectory below and continue the task. Do not repeat the failing approach.";
const LIST_HEADING = "Recent failed tool calls:";
/** Hard cap on the whole message in UTF-8 bytes. */
const MAX_MESSAGE_BYTES = 2e3;
/** Per-failure message truncation in characters before the byte cap runs. */
const MAX_FAILURE_MESSAGE_CHARS = 400;
/** Per-failure name truncation: names are model-supplied and unbounded. */
const MAX_FAILURE_NAME_CHARS = 80;
/** Truncate one string to a maximum number of UTF-16 code units. */
function truncateChars(value, max) {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
/** Render one failure as a markdown bullet, truncating name and message. */
function renderFailure(failure) {
	return `- ${truncateChars(failure.name, MAX_FAILURE_NAME_CHARS)}: ${truncateChars(failure.message.trim(), MAX_FAILURE_MESSAGE_CHARS)}`;
}
/**
* Assemble the escalation guidance text from recent failures.
*
* Only the last {@link MAX_FAILURES} failures are used, and the whole text is
* capped at {@link MAX_MESSAGE_BYTES} UTF-8 bytes by dropping the oldest
* failures. The framework text is preserved verbatim.
* @param failures - failed tool calls in chronological order, including the
*   one that just crossed the threshold.
* @returns the bounded guidance text.
*/
function buildEscalationGuidance(failures) {
	const kept = failures.slice(-4);
	if (kept.length === 0) return FRAMEWORK_TEXT;
	let from = 0;
	while (from < kept.length) {
		const text = `${FRAMEWORK_TEXT}\n\n${LIST_HEADING}\n${kept.slice(from).map(renderFailure).join("\n")}`;
		if (new TextEncoder().encode(text).length <= MAX_MESSAGE_BYTES) return text;
		from += 1;
	}
	return `${FRAMEWORK_TEXT}\n\n${LIST_HEADING}\n${renderFailure(kept[kept.length - 1])}`;
}
//#endregion
//#region lib/types/index.js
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
/** Cordis plugin name. */
const name = "hybrid-coder";
/** Required services: the LLM runtime for provider-route validation. */
const inject = ["llm"];
const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_PREMIUM_STEPS_BEFORE_DEESCALATION = 2;
/** Runtime schema for {@link Config}. */
const Config = z.object({
	premium: z.object({
		provider: z.string().required(),
		model: z.string().required(),
		reasoningEffort: z.string()
	}),
	local: z.object({
		provider: z.string().required(),
		model: z.string().required()
	}),
	escalation: z.object({
		failureThreshold: z.number().step(1).min(1).default(DEFAULT_FAILURE_THRESHOLD),
		premiumStepsBeforeDeescalation: z.number().step(1).min(1).default(DEFAULT_PREMIUM_STEPS_BEFORE_DEESCALATION)
	})
});
const PLUGIN_SOURCE = "@richie.liu/dsh-hybrid-coder";
const TRANSPORT_FAILURE_CODES = new Set(["TRANSPORT", "TIMEOUT"]);
/** Throw on unknown or invalid deployment config before the plugin activates. */
function resolveConfig(raw) {
	const escalation = {
		failureThreshold: raw.escalation?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD,
		premiumStepsBeforeDeescalation: raw.escalation?.premiumStepsBeforeDeescalation ?? DEFAULT_PREMIUM_STEPS_BEFORE_DEESCALATION
	};
	for (const [key, value] of Object.entries(escalation)) if (!Number.isSafeInteger(value) || value < 1) throw new Error(`hybrid-coder: escalation.${key} must be an integer >= 1, got ${value}`);
	if (raw.premium.provider === raw.local.provider && raw.premium.model === raw.local.model) throw new Error("hybrid-coder: premium and local routes must differ");
	return {
		premium: { ...raw.premium },
		local: { ...raw.local },
		escalation
	};
}
/**
* Decide the next route from folded state, applying the de-escalation rule
* without mutating state so identity assembly and the request waterfall agree.
*/
function resolveRoute(state, config) {
	if (state.escalated && !state.planActive && state.cleanPremiumSteps >= config.escalation.premiumStepsBeforeDeescalation) return {
		route: "local",
		recover: true
	};
	return {
		route: effectiveRoute(state),
		recover: false
	};
}
/** Apply a candidate tool outcome to a copy of folded state for thresholding. */
function withToolOutcome(state, outcome) {
	if (outcome === "failure") return {
		...state,
		consecutiveLocalFailures: state.consecutiveLocalFailures + 1
	};
	if (outcome === "ok") return {
		...state,
		consecutiveLocalFailures: 0
	};
	return state;
}
/** Provider/model pair for a route kind. */
function routeTarget(config, route) {
	return route === "premium" ? {
		provider: config.premium.provider,
		model: config.premium.model
	} : {
		provider: config.local.provider,
		model: config.local.model
	};
}
/** Open turn/step at the tail of the log. */
function openTurnStep(events) {
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (event.type === "step/start") return {
			turn: event.data.turn,
			step: event.data.step
		};
		if (event.type === "turn/end" || event.type === "step/end") return void 0;
	}
}
/** Extract plain text from a tool result message, including nested tool-result blocks. */
function toolResultText(message) {
	const textBlocks = message.content.flatMap((block) => typeof block === "object" && block !== null && block.type === "tool-result" ? block.content ?? [] : [block]);
	const texts = [];
	for (const block of textBlocks) {
		if (typeof block !== "object" || block === null) continue;
		const text = block.text;
		if (typeof text === "string" && text.length > 0) texts.push(text);
	}
	return texts.join("\n");
}
/** Map a tool call id to its model-supplied name from the current log. */
function toolName(events, callId) {
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (event.type === "tool/call" && event.data.callId === callId) return event.data.name;
	}
	return callId;
}
/** Recent non-cancelled failed tool calls in the open turn, plus the current one. */
function recentFailures(events, current, max) {
	const openTurn = events.findLast((event) => event.type === "turn/start")?.data.turn;
	const failures = [];
	if (openTurn !== void 0) for (const event of events) {
		if (event.type !== "tool/result" || event.data.turn !== openTurn) continue;
		if (event.data.message.content[0].isError !== true) continue;
		const code = event.data.error?.code;
		if (code === TOOL_ABORTED || code === TOOL_ABORTED_BEFORE_DISPATCH) continue;
		const text = toolResultText(event.data.message).trim();
		failures.push({
			name: toolName(events, event.data.message.source.callId),
			message: text.length > 0 ? text : event.data.error?.name ?? ""
		});
	}
	failures.push(current);
	return failures.slice(-max);
}
/**
* Install the dual-model routing listeners.
* @param ctx - plugin context owning the listeners and provider validation.
* @param raw - deployment routing configuration.
*/
function apply(ctx, raw) {
	const config = resolveConfig(raw);
	const validated = /* @__PURE__ */ new WeakSet();
	/** Assert both configured providers are registered before the first request. */
	function ensureProviders(session) {
		if (validated.has(session)) return;
		const registered = new Set(ctx.llm.listProviders().map((provider) => provider.id));
		const missing = [config.premium.provider, config.local.provider].filter((provider) => !registered.has(provider));
		if (missing.length > 0) throw new Error(`hybrid-coder: no registered LLM adapter for route(s) ${missing.join(", ")}`);
		validated.add(session);
	}
	const disposeRequest = ctx.on("agent/request", async (payload, next) => {
		const seed = await next();
		const { agent, turn, step } = payload;
		ensureProviders(agent.session);
		const decision = resolveRoute(foldHybrid(agent.session.events, config), config);
		if (decision.recover) agent.session.append("hybrid/route", {
			to: "local",
			reason: "recovered",
			turn,
			step
		});
		const target = routeTarget(config, decision.route);
		const { reasoningEffort: _inherited, ...withoutInherited } = seed;
		if (decision.route === "premium") return {
			...withoutInherited,
			...target,
			...config.premium.reasoningEffort === void 0 ? {} : { reasoningEffort: ReasoningEffortId(config.premium.reasoningEffort) }
		};
		return {
			...withoutInherited,
			...target
		};
	});
	const disposeRequestError = ctx.on("agent/request-error", async (payload, next) => {
		const { agent, turn, step, provider, failure } = payload;
		if (provider === config.local.provider && TRANSPORT_FAILURE_CODES.has(failure.code)) {
			agent.session.append("hybrid/route", {
				to: "premium",
				reason: "request-failure",
				turn,
				step
			});
			return { kind: "retry" };
		}
		return next();
	});
	const disposePostExecute = ctx.on("tools/post-execute", async (exec, result, next) => {
		const decision = await next();
		const agent = exec.agent;
		if (agent === void 0) return decision;
		const state = foldHybrid(agent.session.events, config);
		if (effectiveRoute(state) === "local") {
			const outcome = classifyToolResult(result);
			const projected = withToolOutcome(state, outcome);
			const position = openTurnStep(agent.session.events);
			if (outcome === "failure" && position !== void 0 && projected.consecutiveLocalFailures >= config.escalation.failureThreshold) {
				agent.session.append("hybrid/route", {
					to: "premium",
					reason: "tool-failures",
					turn: position.turn,
					step: position.step
				});
				const failures = recentFailures(agent.session.events, {
					name: exec.name,
					message: result.isError ? result.error.message : ""
				}, config.escalation.failureThreshold + 2);
				agent.inject(createUserMessage({
					source: {
						kind: "plugin",
						plugin: PLUGIN_SOURCE
					},
					content: [{
						type: "text",
						text: buildEscalationGuidance(failures)
					}]
				}));
			}
		}
		return decision;
	});
	const disposeAssemble = ctx.on("system-prompt/assemble", async (_assembly, assembleCtx, next) => {
		const assembled = await next();
		const agent = assembleCtx.agent;
		if (agent === void 0) return assembled;
		const { route } = resolveRoute(foldHybrid(agent.session.events, config), config);
		const target = routeTarget(config, route);
		return {
			...assembled,
			variables: {
				...assembled.variables,
				provider: target.provider,
				model: target.model
			}
		};
	});
	ctx.effect(() => () => {
		disposeRequest();
		disposeRequestError();
		disposePostExecute();
		disposeAssemble();
	}, "hybrid-coder: dispose routing listeners");
}
//#endregion
export { Config, apply, buildEscalationGuidance, classifyToolResult, createHybridFoldState, effectiveRoute, foldHybrid, foldHybridEvent, inject, name };
