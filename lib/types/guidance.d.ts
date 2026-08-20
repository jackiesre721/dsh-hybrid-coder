/**
 * Builds the bounded model-facing escalation guidance appended after a local
 * tool-failure streak triggers escalation.
 *
 * @module @richie.liu/dsh-hybrid-coder/guidance
 */
/** One failed tool execution summarized for the stronger model. */
export interface FailedToolCall {
    /** Tool name as the model invoked it. */
    name: string;
    /** Human-readable failure message without an error-class envelope. */
    message: string;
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
export declare function buildEscalationGuidance(failures: readonly FailedToolCall[]): string;
//# sourceMappingURL=guidance.d.ts.map