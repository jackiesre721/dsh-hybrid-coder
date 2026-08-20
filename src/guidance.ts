/**
 * Builds the bounded model-facing escalation guidance appended after a local
 * tool-failure streak triggers escalation.
 *
 * @module @richie.liu/dsh-hybrid-coder/guidance
 */

/** One failed tool execution summarized for the stronger model. */
export interface FailedToolCall {
  /** Tool name as the model invoked it. */
  name: string
  /** Human-readable failure message without an error-class envelope. */
  message: string
}

const FRAMEWORK_TEXT
  = 'The previous model made repeated failed tool calls. A stronger model is now handling the session. '
  + 'Diagnose the failure from the trajectory below and continue the task. Do not repeat the failing approach.'

const LIST_HEADING = 'Recent failed tool calls:'

/** Keep the last this many failures. */
const MAX_FAILURES = 4
/** Hard cap on the whole message in UTF-8 bytes. */
const MAX_MESSAGE_BYTES = 2000
/** Per-failure message truncation in characters before the byte cap runs. */
const MAX_FAILURE_MESSAGE_CHARS = 400
/** Per-failure name truncation: names are model-supplied and unbounded. */
const MAX_FAILURE_NAME_CHARS = 80

/** Truncate one string to a maximum number of UTF-16 code units. */
function truncateChars(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/** Render one failure as a markdown bullet, truncating name and message. */
function renderFailure(failure: FailedToolCall): string {
  const name = truncateChars(failure.name, MAX_FAILURE_NAME_CHARS)
  return `- ${name}: ${truncateChars(failure.message.trim(), MAX_FAILURE_MESSAGE_CHARS)}`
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
export function buildEscalationGuidance(failures: readonly FailedToolCall[]): string {
  const kept = failures.slice(-MAX_FAILURES)
  if (kept.length === 0) return FRAMEWORK_TEXT
  // Drop oldest entries until the whole message fits the byte budget.
  let from = 0
  while (from < kept.length) {
    const body = kept.slice(from).map(renderFailure).join('\n')
    const text = `${FRAMEWORK_TEXT}\n\n${LIST_HEADING}\n${body}`
    if (new TextEncoder().encode(text).length <= MAX_MESSAGE_BYTES) return text
    from += 1
  }
  // A single oversized failure still ships, with name and message truncated.
  // oxlint-disable-next-line typescript/no-non-null-assertion -- the drop loop above proves at least one entry remains
  return `${FRAMEWORK_TEXT}\n\n${LIST_HEADING}\n${renderFailure(kept[kept.length - 1]!)}`
}
