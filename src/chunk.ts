import { MAX_CHUNK_LIMIT } from './config.ts'

export type ChunkMode = 'newline' | 'length'

/**
 * Splits long text into Discord-safe chunks (<= 2000 chars).
 * - 'newline' (default): prefers paragraph/line/word boundaries and preserves fenced code blocks across splits.
 * - 'length': hard splits at the character limit.
 */
export function chunkText(
  text: string,
  limit = MAX_CHUNK_LIMIT,
  mode: ChunkMode = 'newline',
): string[] {
  const maxLen = Math.max(1, Math.min(limit, MAX_CHUNK_LIMIT))
  if (!text) return ['(empty response)']
  if (text.length <= maxLen) return [text]

  if (mode === 'length') {
    const out: string[] = []
    for (let i = 0; i < text.length; i += maxLen) {
      out.push(text.slice(i, i + maxLen))
    }
    return out
  }

  return chunkMarkdown(text, maxLen)
}

/**
 * Splits markdown while preferring paragraph/line boundaries and keeping
 * triple-backtick code fences closed and reopened cleanly across chunks.
 */
export function chunkMarkdown(text: string, limit = MAX_CHUNK_LIMIT): string[] {
  const maxLen = Math.max(20, Math.min(limit, MAX_CHUNK_LIMIT))
  const normalized = text.trim()
  if (!normalized) return ['(empty response)']
  if (normalized.length <= maxLen) return [normalized]

  const chunks: string[] = []
  let remaining = normalized
  let openFence: string | null = null

  while (remaining.length > 0) {
    const prefix = openFence ? `${openFence}\n` : ''
    const reserveForClose = 5
    const budget = Math.max(10, maxLen - prefix.length - reserveForClose)

    if (prefix.length + remaining.length <= maxLen) {
      chunks.push(prefix + remaining)
      break
    }

    let splitAt = findSplitPoint(remaining, budget, openFence !== null)

    if (openFence === null) {
      const unclosed = findUnclosedFenceStart(remaining.slice(0, splitAt))
      if (unclosed) {
        if (unclosed.start > 0) {
          const blockEnd = findFenceBlockEnd(remaining, unclosed.start)
          const blockLen = blockEnd - unclosed.start
          const afterOpeningFence = remaining.slice(unclosed.start, splitAt).trimEnd()
          const hasBodyLines = afterOpeningFence.includes('\n')
          if (blockLen <= maxLen || !hasBodyLines) {
            splitAt = unclosed.start
          }
        } else {
          // Splitting inside a huge code block that starts at index 0: prefer a newline
          // boundary after at least one body line so we don't split a table row mid-line.
          const nl = remaining.lastIndexOf('\n', budget)
          if (nl > unclosed.fence.length) {
            splitAt = nl
          }
        }
      }
    }

    let piece = remaining.slice(0, splitAt).trimEnd()
    if (!piece) {
      piece = remaining.slice(0, budget)
      remaining = remaining.slice(budget)
    } else {
      remaining = remaining.slice(splitAt).replace(/^\n+/, '')
    }

    const nextOpenFence = computeOpenFence(openFence, piece)
    if (nextOpenFence) {
      piece += '\n```'
    }

    chunks.push(prefix + piece)
    openFence = nextOpenFence

    if (openFence !== null) {
      const closingMatch = remaining.match(/^```[ \t]*(?:\n+|$)/)
      if (closingMatch) {
        remaining = remaining.slice(closingMatch[0].length)
        openFence = null
      }
    }
  }

  return chunks
}

const FENCE_OPEN_RE = /^```([a-zA-Z0-9_+-]*)\s*$/
const FENCE_CLOSE_RE = /^```\s*$/

function findSplitPoint(text: string, maxLen: number, insideCodeBlock: boolean): number {
  const minPreferred = Math.floor(maxLen * 0.5)

  if (!insideCodeBlock) {
    const para = text.lastIndexOf('\n\n', maxLen)
    if (para >= minPreferred) return para
  }

  const newline = text.lastIndexOf('\n', maxLen)
  if (newline >= minPreferred) return newline
  if (insideCodeBlock && newline > 0) return newline

  const space = text.lastIndexOf(' ', maxLen)
  if (space >= minPreferred) return space

  return maxLen
}

function findUnclosedFenceStart(segment: string): { start: number; fence: string } | null {
  let openFence: string | null = null
  let openStart = -1
  let offset = 0
  const lines = segment.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (openFence === null) {
      if (FENCE_OPEN_RE.test(line)) {
        openFence = line.trim()
        openStart = offset
      }
    } else if (FENCE_CLOSE_RE.test(line)) {
      openFence = null
      openStart = -1
    }
    offset += line.length + 1
  }

  return openFence !== null ? { start: openStart, fence: openFence } : null
}

function findFenceBlockEnd(text: string, fenceStart: number): number {
  const firstNl = text.indexOf('\n', fenceStart)
  if (firstNl === -1) return text.length

  let pos = firstNl + 1
  while (pos <= text.length) {
    const nextNl = text.indexOf('\n', pos)
    const lineEnd = nextNl === -1 ? text.length : nextNl
    const line = text.slice(pos, lineEnd)
    if (FENCE_CLOSE_RE.test(line)) {
      return lineEnd
    }
    if (nextNl === -1) break
    pos = nextNl + 1
  }
  return text.length
}

function computeOpenFence(initialFence: string | null, segment: string): string | null {
  let fence = initialFence
  for (const line of segment.split('\n')) {
    if (fence === null) {
      if (FENCE_OPEN_RE.test(line)) {
        fence = line.trim()
      }
    } else if (FENCE_CLOSE_RE.test(line)) {
      fence = null
    }
  }
  return fence
}
