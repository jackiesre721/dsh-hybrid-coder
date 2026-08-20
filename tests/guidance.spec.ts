import { describe, expect, it } from 'vitest'
import { buildEscalationGuidance } from '../src/guidance.ts'
import type { FailedToolCall } from '../src/guidance.ts'

const FRAMEWORK = 'The previous model made repeated failed tool calls. A stronger model is now handling the session. '
  + 'Diagnose the failure from the trajectory below and continue the task. Do not repeat the failing approach.'
const HEADING = 'Recent failed tool calls:'

function failure(name: string, message: string): FailedToolCall {
  return { name, message }
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

describe('hybrid-coder escalation guidance', () => {
  it('keeps the framework text verbatim ahead of the failure bullets', () => {
    const text = buildEscalationGuidance([
      failure('read-file', 'permission denied'),
      failure('run-tests', 'compile error'),
    ])
    expect(text.startsWith(`${FRAMEWORK}\n\n${HEADING}\n`)).toBe(true)
    expect(text).toContain('- read-file: permission denied')
    expect(text).toContain('- run-tests: compile error')
  })

  it('trims each failure message before rendering', () => {
    const text = buildEscalationGuidance([failure('lint', '  trailing spaces  ')])
    expect(text).toContain('- lint: trailing spaces')
  })

  it('keeps only the last four failures', () => {
    const text = buildEscalationGuidance([
      failure('tool-a', 'first'),
      failure('tool-b', 'second'),
      failure('tool-c', 'third'),
      failure('tool-d', 'fourth'),
      failure('tool-e', 'fifth'),
    ])
    expect(text).toContain('- tool-e: fifth')
    expect(text).toContain('- tool-d: fourth')
    expect(text).toContain('- tool-c: third')
    expect(text).toContain('- tool-b: second')
    expect(text).not.toContain('tool-a')
    expect(text.match(/^- /gmu) ?? []).toHaveLength(4)
  })

  it('caps the whole message at 2000 UTF-8 bytes by dropping the oldest failures', () => {
    const longMessage = '错'.repeat(300)
    const text = buildEscalationGuidance([
      failure('tool-a', longMessage),
      failure('tool-b', longMessage),
      failure('tool-c', longMessage),
      failure('tool-d', longMessage),
    ])
    expect(utf8Bytes(text)).toBeLessThanOrEqual(2000)
    expect(text.startsWith(FRAMEWORK)).toBe(true)
    // Dropping is oldest-first: only the newest failure survives the byte budget.
    expect(text).toContain('- tool-d:')
    expect(text).not.toContain('tool-a')
    expect(text).not.toContain('tool-b')
    expect(text).not.toContain('tool-c')
  })

  it('truncates a single over-long failure message to 400 characters', () => {
    const text = buildEscalationGuidance([failure('tool-a', 'x'.repeat(500))])
    const bullet = text.split('\n').find(line => line.startsWith('- tool-a:'))!
    expect(bullet.endsWith('…')).toBe(true)
    expect(bullet.length).toBeLessThanOrEqual('- tool-a: '.length + 400)
  })

  it('ships a single oversized failure even when its bullet cannot fit the budget', () => {
    const text = buildEscalationGuidance([failure('tool-' + 'x'.repeat(600), '错'.repeat(400))])
    expect(text.startsWith(`${FRAMEWORK}\n\n${HEADING}\n- tool-`)).toBe(true)
    expect(text).toContain('…')
  })

  it('returns only the framework text when no failures are supplied', () => {
    expect(buildEscalationGuidance([])).toBe(FRAMEWORK)
  })
})
