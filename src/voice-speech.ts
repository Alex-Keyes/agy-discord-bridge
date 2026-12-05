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
    `Your reply will be spoken aloud via TTS and mirrored to text chat. ` +
    `Keep your reply concise, natural, and conversational (1-3 short sentences of plain spoken prose — avoid markdown tables, bullet lists, code blocks, or long paths/URLs unless explicitly requested). ` +
    `You can still check project status, run quick tools, or spawn background subagents via spawn_subagent and briefly tell the user what you kicked off.]`

  const channelBlock = `<channel ${attrStr}>\n${voiceHint}\n${params.transcript}\n</channel>`
  return params.subagentUpdatesBlock
    ? `${params.subagentUpdatesBlock}\n\n${channelBlock}`
    : channelBlock
}
