import { couldStillBeNoReply } from './reply-streamer.ts'

export interface VoiceInboundPromptParams {
  chatId: string
  textChannelName?: string
  voiceChannelId: string
  voiceChannelName: string
  userId: string
  username: string
  transcript: string
  timestamp?: string
  subagentUpdatesBlock?: string
}

const KNOWN_HALLUCINATIONS = new Set([
  'thanks for watching',
  'thank you for watching',
  'thanks for watching!',
  'thank you for watching!',
  'please subscribe',
  'subscribe to my channel',
  'like and subscribe',
  'subtitles by the amara.org community',
  'amara.org',
  'transcribed by https://otter.ai',
  '[music]',
  '(music)',
  '[applause]',
  '(applause)',
  '[silence]',
  '(silence)',
  'music',
  'mbc',
  'you',
])

const VOICE_STOP_PHRASES = new Set([
  'stop talking',
  'stop speaking',
  'quiet',
  'be quiet',
  'shush',
  'cancel speech',
  'shut up',
])

function escapeXmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Detects empty, punctuation-only, or common Whisper silence/noise hallucinations.
 */
export function isLikelyHallucination(transcript: string, audioDurationSec = 1): boolean {
  const trimmed = transcript.trim()
  if (!trimmed) return true

  // Strip punctuation/symbols to check if any real word characters remain
  const alphaNum = trimmed.replace(/[^\p{L}\p{N}]+/gu, '')
  if (!alphaNum) return true

  const normalized = trimmed
    .toLowerCase()
    .replace(/[.,!?;:'"`~]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (KNOWN_HALLUCINATIONS.has(normalized)) {
    // Allow single-word "you" only if it was part of a longer clip, otherwise filter
    return normalized !== 'you' || audioDurationSec < 1.5
  }
  if (/^\[[^\]]+\]$/.test(trimmed) || /^\([^)]+\)$/.test(trimmed)) {
    return true
  }
  if (normalized.includes('subtitles by') || normalized.includes('amara.org')) {
    return true
  }
  return false
}

/**
 * Returns true if the spoken transcript is an explicit request to stop current TTS playback.
 */
export function isVoiceStopCommand(transcript: string): boolean {
  const normalized = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return VOICE_STOP_PHRASES.has(normalized)
}

/**
 * Cleans Discord/Markdown text into natural spoken prose suitable for local TTS.
 */
export function prepareTextForSpeech(markdown: string, maxChars = 1200): string {
  if (!markdown) return ''

  let text = markdown.replace(/\r\n/g, '\n')
  let hadCodeBlock = false

  // Replace fenced code blocks
  text = text.replace(/```[\s\S]*?```/g, () => {
    hadCodeBlock = true
    return ' '
  })

  // Convert markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|file:\/\/[^)\s]+)\)/g, '$1')

  // Replace raw URLs with a brief spoken cue (avoid spelling out https://...)
  let sawUrl = false
  text = text.replace(/https?:\/\/[^\s<>)\]]+/g, () => {
    if (!sawUrl) {
      sawUrl = true
      return 'the link in chat'
    }
    return ''
  })

  // Strip Discord custom emojis <:name:123> and mentions <@123> <#123> <@&123>
  text = text.replace(/<a?:[a-zA-Z0-9_]+:\d+>/g, ' ')
  text = text.replace(/<[@#][!&]?\d+>/g, ' ')

  // Strip markdown table separator rows and pipe delimiters
  text = text.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, ' ')
  text = text.replace(/\|/g, ', ')

  // Strip headings, blockquotes, horizontal rules
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, ' ')

  // Convert list items into sentence-like clauses
  text = text.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')

  // Strip inline code, bold, italic, strikethrough markers
  text = text.replace(/`([^`]+)`/g, '$1')
  text = text.replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
  text = text.replace(/(\*|_)(.*?)\1/g, '$2')

  // Join newlines gracefully with punctuation if a line doesn't end in punctuation
  const lines = text
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => (/[.!?…,:;]$/.test(l) ? l : `${l}.`))

  let cleaned = lines.join(' ')

  // Normalize punctuation spacing and repeated punctuation
  cleaned = cleaned
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/([.,!?;:])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned && hadCodeBlock) {
    return 'I shared a code snippet in the text channel.'
  }

  if (maxChars > 0 && cleaned.length > maxChars) {
    const suffix = ' Check the text channel for the full details.'
    const budget = Math.max(80, maxChars - suffix.length)
    const slice = cleaned.slice(0, budget)
    // Try to cut cleanly at the last sentence boundary
    const lastPunct = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '))
    if (lastPunct > budget * 0.45) {
      cleaned = slice.slice(0, lastPunct + 1).trim() + suffix
    } else {
      const lastSpace = slice.lastIndexOf(' ')
      cleaned = (lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trim().replace(/[,;:\-]+$/, '') + '.' + suffix
    }
  }

  return cleaned
}

/**
 * Splits cleaned spoken text into natural sentence chunks so TTS playback can start
 * quickly on the first sentence while subsequent sentences synthesize in parallel.
 */
export function splitIntoSpeechChunks(text: string, maxChunkChars = 220): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.length <= maxChunkChars) return [trimmed]

  // Split on sentence boundaries while keeping punctuation attached
  const rawSentences = trimmed.match(/[^.!?]+(?:[.!?]+["')]*|$)/g) ?? [trimmed]
  const sentences = rawSentences.map(s => s.trim()).filter(Boolean)

  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if (sentence.length > maxChunkChars) {
      if (current) {
        chunks.push(current)
        current = ''
      }
      // Split long sentence on commas/semicolons or spaces
      let rem = sentence
      while (rem.length > maxChunkChars) {
        const window = rem.slice(0, maxChunkChars)
        let cut = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(' — '))
        if (cut < maxChunkChars * 0.4) {
          cut = window.lastIndexOf(' ')
        }
        if (cut <= 0) cut = maxChunkChars
        chunks.push(rem.slice(0, cut + 1).trim())
        rem = rem.slice(cut + 1).trim()
      }
      if (rem) current = rem
      continue
    }

    // Keep the very first chunk snappy (~140 chars) for low time-to-first-audio
    const targetLimit = chunks.length === 0 ? Math.min(maxChunkChars, 140) : maxChunkChars
    if (!current) {
      current = sentence
    } else if (current.length + 1 + sentence.length <= targetLimit) {
      current = `${current} ${sentence}`
    } else {
      chunks.push(current)
      current = sentence
    }
  }

  if (current) chunks.push(current)
  return chunks
}

const ABBREV_END_RE = /\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|no|e\.g|i\.e)\.$/i
const LIST_MARKER_ONLY_RE = /^\s*(?:[-*•]|\d+[.)]|#{1,6})\s*$/

function hasUnclosedInlineSyntax(text: string): boolean {
  // Unclosed inline code span
  let backticks = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') backticks++
  }
  if (backticks % 2 === 1) return true

  // Unclosed markdown link [label](url)
  let squareDepth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '[') squareDepth++
    else if (ch === ']' && squareDepth > 0) squareDepth--
  }
  if (squareDepth > 0) return true
  if (/\]\([^)]*$/.test(text)) return true

  // Unclosed Discord mention/emoji tag <@123 or <:name:123
  const lastLt = text.lastIndexOf('<')
  if (lastLt !== -1 && text.indexOf('>', lastLt) === -1) return true

  return false
}

export interface StreamingSpeechSegmenterOptions {
  /** Max total spoken chars across the whole streamed reply (default 1200). */
  maxSpeechChars?: number
  /** Min chars before splitting the very first chunk on a clause break (default 55). */
  firstClauseMinChars?: number
  /** Max chars before forcing a word-boundary split on the first chunk (default 110). */
  firstChunkMaxChars?: number
  /** Max chars before forcing a word-boundary split on subsequent chunks (default 180). */
  maxChunkChars?: number
}

/**
 * Incremental sentence/clause segmenter for live LLM text_delta streams.
 *
 * Emits cleaned, ready-to-synthesize spoken chunks as soon as the first sentence
 * (or opening clause of a long first sentence) arrives, while suppressing
 * `NO_REPLY` sentinels, skipping fenced code blocks, and respecting `maxSpeechChars`.
 */
export class StreamingSpeechSegmenter {
  private readonly maxSpeechChars: number
  private readonly firstClauseMinChars: number
  private readonly firstChunkMaxChars: number
  private readonly maxChunkChars: number

  private rawBuffer = ''
  private pending = ''
  private lastStepIndex?: number
  private inCodeFence = false
  private sawCodeFence = false
  private emittedCount = 0
  private emittedChars = 0
  private truncated = false

  constructor(options?: StreamingSpeechSegmenterOptions) {
    this.maxSpeechChars = options?.maxSpeechChars ?? 1200
    this.firstClauseMinChars = options?.firstClauseMinChars ?? 55
    this.firstChunkMaxChars = options?.firstChunkMaxChars ?? 110
    this.maxChunkChars = options?.maxChunkChars ?? 180
  }

  get hasEmitted(): boolean {
    return this.emittedCount > 0
  }

  /**
   * Feeds a raw `text_delta` from `agy` and returns zero or more cleaned spoken
   * chunks ready for immediate TTS synthesis.
   */
  push(delta: string, stepIndex?: number): string[] {
    if (this.truncated || !delta) return []

    let chunk = delta.replace(/\r\n/g, '\n')
    if (
      stepIndex !== undefined &&
      this.lastStepIndex !== undefined &&
      stepIndex !== this.lastStepIndex &&
      this.rawBuffer.length > 0 &&
      !this.rawBuffer.endsWith('\n')
    ) {
      chunk = `\n\n${chunk}`
    }
    if (stepIndex !== undefined) {
      this.lastStepIndex = stepIndex
    }

    this.rawBuffer += chunk
    this.pending += chunk

    if (this.emittedCount === 0 && couldStillBeNoReply(this.rawBuffer)) {
      return []
    }

    const out: string[] = []
    this.drainPending(out)
    return out
  }

  /**
   * Flushes any remaining buffered text at end of turn.
   */
  flush(): string[] {
    if (this.truncated) return []
    if (this.emittedCount === 0 && couldStillBeNoReply(this.rawBuffer)) {
      this.pending = ''
      return []
    }

    const out: string[] = []
    if (!this.inCodeFence && this.pending.trim()) {
      const cleaned = prepareTextForSpeech(this.pending, 0)
      if (cleaned) {
        const parts = splitIntoSpeechChunks(cleaned, this.maxChunkChars)
        for (const part of parts) {
          this.emitCleaned(part, out)
          if (this.truncated) break
        }
      }
    }
    this.pending = ''

    if (this.emittedCount === 0 && this.sawCodeFence) {
      this.emitCleaned('I shared a code snippet in the text channel.', out)
    }

    return out
  }

  private drainPending(out: string[]): void {
    while (!this.truncated && this.pending.length > 0) {
      if (this.inCodeFence) {
        const closeIdx = this.pending.indexOf('```')
        if (closeIdx === -1) {
          // Keep last 2 chars in case closing ``` spans the next delta
          if (this.pending.length > 2) {
            this.pending = this.pending.slice(-2)
          }
          return
        }
        this.inCodeFence = false
        this.pending = this.pending.slice(closeIdx + 3)
        continue
      }

      const openIdx = this.pending.indexOf('```')
      if (openIdx !== -1) {
        const before = this.pending.slice(0, openIdx)
        if (before.trim()) {
          this.emitRaw(before, out)
        }
        this.inCodeFence = true
        this.sawCodeFence = true
        this.pending = this.pending.slice(openIdx + 3)
        continue
      }

      // Hold 1-2 trailing backticks in case they start a ``` code fence on the next delta
      let trailingTicks = 0
      while (
        trailingTicks < 2 &&
        trailingTicks < this.pending.length &&
        this.pending[this.pending.length - 1 - trailingTicks] === '`'
      ) {
        trailingTicks++
      }
      const scannable =
        trailingTicks > 0 ? this.pending.slice(0, this.pending.length - trailingTicks) : this.pending
      if (!scannable) return

      const cut = this.findNextCutIndex(scannable)
      if (cut === -1) return

      const rawPiece = scannable.slice(0, cut)
      this.pending = this.pending.slice(cut).replace(/^[ \t]+/, '')
      this.emitRaw(rawPiece, out)
    }
  }

  private findNextCutIndex(text: string): number {
    // 1. Sentence boundary: [.!?…] (with optional closing quote/paren) followed by whitespace/newline
    const sentRe = /[.!?…]["')]*\s+/g
    let m: RegExpExecArray | null
    while ((m = sentRe.exec(text)) !== null) {
      const end = m.index + m[0].length
      const prefix = text.slice(0, end).trim()
      if (prefix.length < 4 || !/[\p{L}\p{N}]/u.test(prefix)) continue
      if (LIST_MARKER_ONLY_RE.test(prefix)) continue
      if (ABBREV_END_RE.test(prefix)) continue
      if (hasUnclosedInlineSyntax(prefix)) continue
      return end
    }

    // 2. Explicit newline boundary once a meaningful line has accumulated
    let nlIdx = text.indexOf('\n')
    while (nlIdx !== -1) {
      const prefix = text.slice(0, nlIdx).trim()
      if (
        prefix.length >= 16 &&
        !LIST_MARKER_ONLY_RE.test(prefix) &&
        !hasUnclosedInlineSyntax(prefix)
      ) {
        return nlIdx + 1
      }
      nlIdx = text.indexOf('\n', nlIdx + 1)
    }

    // 3. Early opening-clause break on chunk 0 so long opening sentences start speaking fast
    if (this.emittedCount === 0 && text.length >= this.firstClauseMinChars) {
      const clauseRe = /(?:[,;:]\s+|(?:\s+—\s+|\s+–\s+|\s+-\s+))/g
      let cm: RegExpExecArray | null
      while ((cm = clauseRe.exec(text)) !== null) {
        const end = cm.index + cm[0].length
        const prefix = text.slice(0, end).trim()
        if (prefix.length < 24 || LIST_MARKER_ONLY_RE.test(prefix)) continue
        if (hasUnclosedInlineSyntax(prefix)) continue
        return end
      }
    }

    // 4. Hard safety cap at a word boundary if no punctuation arrives
    const softMax = this.emittedCount === 0 ? this.firstChunkMaxChars : this.maxChunkChars
    if (text.length >= softMax) {
      const window = text.slice(0, softMax)
      let ws = window.lastIndexOf(' ')
      while (ws >= 35) {
        const prefix = text.slice(0, ws).trim()
        if (!hasUnclosedInlineSyntax(prefix)) {
          return ws + 1
        }
        ws = window.lastIndexOf(' ', ws - 1)
      }
    }

    return -1
  }

  private emitRaw(raw: string, out: string[]): void {
    const cleaned = prepareTextForSpeech(raw, 0)
    if (!cleaned) return
    this.emitCleaned(cleaned, out)
  }

  private emitCleaned(cleaned: string, out: string[]): void {
    if (this.truncated || !cleaned) return

    if (this.maxSpeechChars > 0 && this.emittedChars + cleaned.length > this.maxSpeechChars) {
      const suffix = 'Check the text channel for the full details.'
      const remaining = this.maxSpeechChars - this.emittedChars
      if (remaining >= suffix.length + 30) {
        const clipped = prepareTextForSpeech(cleaned, remaining)
        if (clipped) {
          out.push(clipped)
          this.emittedCount += 1
          this.emittedChars += clipped.length + 1
        }
      } else {
        out.push(suffix)
        this.emittedCount += 1
        this.emittedChars += suffix.length + 1
      }
      this.truncated = true
      return
    }

    out.push(cleaned)
    this.emittedCount += 1
    this.emittedChars += cleaned.length + 1
  }
}

/**
 * Builds an inbound <channel> prompt for agy from a Discord voice utterance,
 * including a spoken-reply hint so answers sound natural over voice while still
 * allowing full project tool/subagent capabilities.
 */
export function buildVoiceInboundPrompt(params: VoiceInboundPromptParams): string {
  const attrs: Array<[string, string]> = [
    ['source', 'discord-voice'],
    ['chat_id', params.chatId],
    ['voice_channel', params.voiceChannelName],
    ['voice_channel_id', params.voiceChannelId],
    ['user', params.username],
    ['user_id', params.userId],
    ['ts', params.timestamp ?? new Date().toISOString()],
  ]
  if (params.textChannelName) {
    attrs.push(['channel_name', `#${params.textChannelName}`])
  }

  const attrStr = attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')
  const voiceHint =
    `[Voice mode: Spoken live by @${params.username} in voice channel "${params.voiceChannelName}". ` +
    `Your reply streams live to TTS sentence-by-sentence and is mirrored to text chat automatically — just reply directly as plain text (do not call discord.reply unless attaching files). ` +
    `Lead immediately with the direct answer in a crisp first sentence, and keep the whole reply natural and conversational (1-3 short sentences of plain spoken prose — avoid markdown tables, bullet lists, code blocks, or long paths/URLs unless explicitly requested). ` +
    `You can still check project status, run quick tools, or spawn background subagents via spawn_subagent and briefly tell the user what you kicked off.]`

  const channelBlock = `<channel ${attrStr}>\n${voiceHint}\n${params.transcript}\n</channel>`
  return params.subagentUpdatesBlock
    ? `${params.subagentUpdatesBlock}\n\n${channelBlock}`
    : channelBlock
}
