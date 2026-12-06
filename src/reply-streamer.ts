import { type ChunkMode, chunkText } from './chunk.ts'
import { DEFAULT_STREAM_EDIT_INTERVAL_MS, MAX_CHUNK_LIMIT } from './config.ts'
import { formatMarkdownTables } from './markdown-table.ts'
import { NO_REPLY_TOKEN, cleanAgentResponse, isNoReply } from './response-policy.ts'

const SINGLE_NO_REPLY_LINE_RE = /^[\[`<*_\s]*NO_REPLY[\]`>*_.\s]*$/i
const NO_REPLY_PREFIX_LINE_RE = /^[\[`<*_]{0,2}[A-Za-z_]*$/

function couldLineBeNoReply(trimmedLine: string): boolean {
  if (!trimmedLine) return true
  if (SINGLE_NO_REPLY_LINE_RE.test(trimmedLine)) return true
  if (!NO_REPLY_PREFIX_LINE_RE.test(trimmedLine)) return false
  const letters = trimmedLine.replace(/^[\[`<*_]+/, '').toUpperCase()
  if (!letters) return trimmedLine.length <= 2
  return NO_REPLY_TOKEN.startsWith(letters)
}

/**
 * Returns true while buffered streaming text is empty or could still turn out
 * to be a silent `NO_REPLY` sentinel (including partial prefixes like `N`, `NO_`,
 * `[NO_REP`, or multi-line `NO_REPLY`). Prevents flashing `NO_REPLY` to Discord.
 */
export function couldStillBeNoReply(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  const lines = trimmed
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (lines.length === 0) return true
  return lines.every(couldLineBeNoReply)
}

export interface StreamedMessageHandle {
  id: string
  edit(content: string): Promise<void>
  delete?(): Promise<void>
}

export interface StreamingReplyOptions {
  /** Max characters per Discord message chunk (clamped to <= 2000). */
  chunkLimit?: number
  /** Chunk split strategy ('newline' | 'length'). */
  chunkMode?: ChunkMode
  /** Minimum interval in ms between progressive message edits (default 700ms). */
  editIntervalMs?: number
  /** Brief initial coalesce delay in ms before posting the first streamed message (default 80ms). */
  initialDelayMs?: number
  /** Sends a new Discord message chunk. chunkIndex 0 is the first message; >0 are overflow chunks. */
  sendChunk(content: string, chunkIndex: number): Promise<StreamedMessageHandle | null>
  /** Optional callback fired once the first streamed message is posted. */
  onFirstSent?: () => void
  /** Optional error logger for non-fatal interim edit failures. */
  onError?: (err: unknown) => void
}

export interface FinalizeStreamResult {
  /** True if at least one message was already sent progressively before finalize(). */
  usedStreaming: boolean
  /** Total number of Discord messages making up the delivered reply. */
  messageCount: number
}

interface TrackedMessage {
  handle: StreamedMessageHandle
  content: string
}

/**
 * Rate-limit-safe progressive Discord reply streamer.
 *
 * Buffers initial tokens while the text could still be `NO_REPLY`, sends the
 * first Discord message once real content arrives, throttles subsequent
 * `edit_message` updates (strictly serialized, never overlapping), splits
 * overflow past `chunkLimit` into follow-up messages, and performs one final
 * authoritative reconciliation pass (with Markdown -> ASCII table conversion)
 * when the turn finishes.
 */
export class StreamingReplyController {
  private readonly chunkLimit: number
  private readonly chunkMode: ChunkMode
  private readonly editIntervalMs: number
  private readonly initialDelayMs: number
  private readonly sendChunk: StreamingReplyOptions['sendChunk']
  private readonly onFirstSent?: () => void
  private readonly onError?: (err: unknown) => void

  private rawBuffer = ''
  private lastStepIndex?: number
  private sentMessages: TrackedMessage[] = []
  private aborted = false
  private finalized = false
  private dirty = false
  private flushing = false
  private flushPromise: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastFlushAt = 0

  constructor(options: StreamingReplyOptions) {
    this.chunkLimit = Math.max(1, Math.min(options.chunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
    this.chunkMode = options.chunkMode ?? 'newline'
    this.editIntervalMs = Math.max(0, options.editIntervalMs ?? DEFAULT_STREAM_EDIT_INTERVAL_MS)
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? 80)
    this.sendChunk = options.sendChunk
    this.onFirstSent = options.onFirstSent
    this.onError = options.onError
  }

  get hasSentAny(): boolean {
    return this.sentMessages.length > 0
  }

  get isAborted(): boolean {
    return this.aborted
  }

  onTextDelta(delta: string, stepIndex?: number): void {
    if (this.aborted || this.finalized || !delta) return

    if (
      stepIndex !== undefined &&
      this.lastStepIndex !== undefined &&
      stepIndex !== this.lastStepIndex &&
      this.rawBuffer.length > 0 &&
      !this.rawBuffer.endsWith('\n')
    ) {
      this.rawBuffer += '\n\n'
    }
    if (stepIndex !== undefined) {
      this.lastStepIndex = stepIndex
    }

    this.rawBuffer += delta

    if (this.sentMessages.length === 0 && couldStillBeNoReply(this.rawBuffer)) {
      return
    }

    this.dirty = true
    this.scheduleFlush()
  }

  /**
   * Immediately halts progressive streaming (e.g. when the agent explicitly
   * called the `discord.reply` MCP tool, opted for `NO_REPLY`, or hit an error).
   */
  abort(): void {
    this.aborted = true
    this.clearTimer()
  }

  /**
   * Waits for any in-flight interim flush to settle, then reconciles Discord
   * messages to match the final formatted response (including ASCII tables).
   */
  async finalize(finalText: string): Promise<FinalizeStreamResult> {
    this.finalized = true
    this.clearTimer()

    if (this.flushPromise) {
      await this.flushPromise
    }

    if (this.aborted) {
      return {
        usedStreaming: this.sentMessages.length > 0,
        messageCount: this.sentMessages.length,
      }
    }

    const usedStreaming = this.sentMessages.length > 0
    const formatted = formatMarkdownTables(finalText)
    const chunks = chunkText(formatted, this.chunkLimit, this.chunkMode)

    for (let i = 0; i < chunks.length; i++) {
      const target = chunks[i]!
      const existing = this.sentMessages[i]
      if (existing) {
        if (existing.content !== target) {
          try {
            await existing.handle.edit(target)
            existing.content = target
          } catch (err) {
            this.onError?.(err)
            // If the streamed message was deleted or became uneditable, fall back to a fresh message.
            const replacement = await this.sendChunk(target, i)
            if (replacement) {
              this.sentMessages[i] = { handle: replacement, content: target }
            }
          }
        }
      } else {
        const handle = await this.sendChunk(target, i)
        if (!handle) break
        this.sentMessages.push({ handle, content: target })
      }
    }

    // If an earlier multi-step interim preview spilled into extra messages that
    // are no longer present in the final authoritative response, clean them up.
    if (this.sentMessages.length > chunks.length) {
      const extras = this.sentMessages.splice(chunks.length)
      for (const extra of extras) {
        if (extra.handle.delete) {
          try {
            await extra.handle.delete()
          } catch (err) {
            this.onError?.(err)
          }
        }
      }
    }

    return {
      usedStreaming,
      messageCount: this.sentMessages.length,
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleFlush(): void {
    if (this.aborted || this.finalized || this.flushing || this.timer !== null) return

    let delay: number
    if (this.sentMessages.length === 0 && this.lastFlushAt === 0) {
      delay = this.initialDelayMs
    } else {
      const elapsed = Date.now() - this.lastFlushAt
      delay = Math.max(0, this.editIntervalMs - elapsed)
    }

    if (delay === 0) {
      void this.flushInterim()
      return
    }

    this.timer = setTimeout(() => {
      this.timer = null
      void this.flushInterim()
    }, delay)
  }

  private async flushInterim(): Promise<void> {
    if (this.aborted || this.finalized || this.flushing || !this.dirty) return
    this.flushing = true

    const run = (async () => {
      this.dirty = false
      const cleaned = cleanAgentResponse(this.rawBuffer)
      if (!cleaned || isNoReply(cleaned)) return

      const chunks = chunkText(cleaned, this.chunkLimit, this.chunkMode)
      for (let i = 0; i < chunks.length; i++) {
        if (this.aborted || this.finalized) break
        const target = chunks[i]!
        const existing = this.sentMessages[i]
        if (existing) {
          if (existing.content !== target) {
            try {
              await existing.handle.edit(target)
              existing.content = target
            } catch (err) {
              this.onError?.(err)
            }
          }
        } else {
          try {
            const handle = await this.sendChunk(target, i)
            if (!handle) break
            const wasFirst = this.sentMessages.length === 0
            this.sentMessages.push({ handle, content: target })
            if (wasFirst) {
              try {
                this.onFirstSent?.()
              } catch {}
            }
          } catch (err) {
            this.onError?.(err)
            break
          }
        }
      }
      this.lastFlushAt = Date.now()
    })()

    this.flushPromise = run
    try {
      await run
    } finally {
      this.flushing = false
      this.flushPromise = null
      if (!this.aborted && !this.finalized && this.dirty) {
        this.scheduleFlush()
      }
    }
  }
}
