import type { GroupPolicy, GroupResponseMode } from './config.ts'

export const NO_REPLY_TOKEN = 'NO_REPLY'

const SINGLE_NO_REPLY_LINE_RE = /^[\[`<*_\s]*NO_REPLY[\]`>*_.\s]*$/i

/**
 * Returns true if the agent's entire response consists only of the silent NO_REPLY sentinel
 * (one or more lines, optionally wrapped in simple punctuation/markdown delimiters like [NO_REPLY] or `NO_REPLY`).
 */
export function isNoReply(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const lines = trimmed
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  return lines.length > 0 && lines.every(l => SINGLE_NO_REPLY_LINE_RE.test(l))
}

/**
 * Removes standalone `NO_REPLY` sentinel lines when mixed with real response text
 * (e.g. multi-step agy turns where an earlier planner step emitted `NO_REPLY` before
 * a later step produced the actual reply). Preserves pure `NO_REPLY` responses so
 * `isNoReply` / `shouldSuppressFallbackReply` still suppress them.
 */
export function cleanAgentResponse(text: string): string {
  const trimmed = text.trim()
  if (!trimmed || isNoReply(trimmed)) return trimmed
  const filtered = trimmed
    .split(/\r?\n/)
    .filter(line => !SINGLE_NO_REPLY_LINE_RE.test(line.trim()))
  return filtered.join('\n').trim()
}

export interface FallbackReplyDecisionInput {
  response: string
  repliedViaTool: boolean
}

/**
 * Determines whether the bridge should skip posting a fallback text reply after a turn.
 */
export function shouldSuppressFallbackReply(
  turn: FallbackReplyDecisionInput,
  options: { isDynamic: boolean },
): boolean {
  if (turn.repliedViaTool) return true
  if (isNoReply(turn.response)) return true
  if (options.isDynamic && turn.response.trim() === '') return true
  return false
}

export type GroupDecision =
  | { action: 'drop' }
  | {
      action: 'deliver'
      responseMode: GroupResponseMode
      mentioned: boolean
      /** True when observing unmentioned chatter in dynamic mode (skip typing/ack noise). */
      isDynamicAmbient: boolean
    }

/**
 * Resolves the effective response mode for a guild channel policy.
 */
export function resolveGroupResponseMode(policy: GroupPolicy): GroupResponseMode {
  return policy.responseMode === 'dynamic' ? 'dynamic' : 'always'
}

/**
 * Returns true if the bridge needs to evaluate mention status for this group policy.
 */
export function needsMentionCheck(policy: GroupPolicy): boolean {
  const mode = resolveGroupResponseMode(policy)
  if (mode === 'dynamic') return true
  return policy.requireMention ?? true
}

/**
 * Evaluates guild-channel access and dynamic/ambient delivery flags.
 */
export function evaluateGroupPolicy(
  policy: GroupPolicy | undefined,
  senderId: string,
  mentioned: boolean,
): GroupDecision {
  if (!policy) return { action: 'drop' }

  const groupAllowFrom = policy.allowFrom ?? []
  if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) {
    return { action: 'drop' }
  }

  const responseMode = resolveGroupResponseMode(policy)
  const requireMention = responseMode === 'dynamic' ? false : (policy.requireMention ?? true)

  if (requireMention && !mentioned) {
    return { action: 'drop' }
  }

  return {
    action: 'deliver',
    responseMode,
    mentioned,
    isDynamicAmbient: responseMode === 'dynamic' && !mentioned,
  }
}
