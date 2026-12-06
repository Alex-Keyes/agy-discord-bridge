import { homedir } from 'os'
import { DEFAULT_SUBAGENT_LIVE_FEED_INTERVAL_MS } from './config.ts'
import { formatDurationShort } from './discord-status.ts'
import { type AgyStepUpdate, TranscriptThinkingTailer } from './stream-logger.ts'

export type LiveFeedStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type LiveFeedPhase = 'starting' | 'thinking' | 'tools' | 'writing'
export type ToolTrailState = 'running' | 'done' | 'error' | 'cancelled'

export interface ToolTrailEntry {
  stepIndex?: number
  name: string
  displayName: string
  icon: string
  target?: string
  state: ToolTrailState
  durationSeconds?: number
}

export interface SubagentLiveFeedSnapshot {
  id: string
  role: string
  status: LiveFeedStatus
  phase: LiveFeedPhase
  startedAt: number
  durationSeconds?: number
  toolCount: number
  thinkingSnippet?: string
  toolTrail: ToolTrailEntry[]
  error?: string
  summary?: string
}

export interface FinalizeFeedDetails {
  durationSeconds?: number
  error?: string
  summary?: string
  toolCount?: number
}

export interface SubagentLiveFeedOptions {
  subagentId: string
  role: string
  threadId: string
  cwd?: string
  startedAt?: number
  minEditIntervalMs?: number
  refreshIntervalMs?: number
  maxToolTrail?: number
  maxThinkingChars?: number
  brainDir?: string
  now?: () => number
  sendMessage(chatId: string, content: string): Promise<string | null>
  editMessage(chatId: string, messageId: string, content: string): Promise<boolean>
  onError?: (err: unknown) => void
}

const DISCORD_SAFE_LIMIT = 1950
const DEFAULT_REFRESH_INTERVAL_MS = 10_000
const DEFAULT_MAX_TOOL_TRAIL = 5
const DEFAULT_MAX_THINKING_CHARS = 200
const MAX_THINKING_BUFFER_CHARS = 4000
const TRIMMED_THINKING_BUFFER_CHARS = 2000

function compactInline(val: string): string {
  return val
    .replace(/`{3,}/g, "'''")
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateInline(val: string, maxLen: number): string {
  const clean = compactInline(val)
  if (clean.length <= maxLen) return clean
  return clean.slice(0, maxLen - 1) + '…'
}

function escapeInlineTarget(val: string): string {
  // Neutralize raw code fences or newlines that could break bullet lines.
  return val.replace(/`+/g, "'").replace(/[\r\n]+/g, ' ').trim()
}

function formatToolCount(n: number): string {
  return `${n} tool${n === 1 ? '' : 's'}`
}

function normalizePathTarget(raw: string, cwd?: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (cwd) {
    const cleanCwd = cwd.replace(/\/+$/, '')
    if (trimmed === cleanCwd) return '.'
    if (trimmed.startsWith(cleanCwd + '/')) {
      return trimmed.slice(cleanCwd.length + 1)
    }
  }
  const home = homedir().replace(/\/+$/, '')
  if (home && trimmed.startsWith(home + '/')) {
    return '~/' + trimmed.slice(home.length + 1)
  }
  return trimmed
}

/**
 * Returns a clean, recognizable emoji icon for a tool or MCP call.
 */
export function getToolIcon(toolName: string): string {
  const lower = toolName.toLowerCase()
  if (
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'view_file_outline' ||
    lower === 'view_code_item' ||
    lower === 'read_resource' ||
    lower === 'read_terminal'
  ) {
    return '📖'
  }
  if (
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower === 'write_to_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'create_file'
  ) {
    return '✏️'
  }
  if (
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'command_status' ||
    lower === 'send_command_input'
  ) {
    return '⚡'
  }
  if (
    lower === 'grep_search' ||
    lower === 'find_by_name' ||
    lower === 'list_dir' ||
    lower === 'list_resources' ||
    lower === 'search_web' ||
    lower === 'read_url_content'
  ) {
    return '🔍'
  }
  if (
    lower === 'subagent' ||
    lower === 'invoke_subagent' ||
    lower === 'define_subagent' ||
    lower === 'manage_subagents' ||
    lower === 'spawn_subagent' ||
    lower === 'run_workflow' ||
    lower === 'swarm'
  ) {
    return '🤖'
  }
  if (
    lower.startsWith('discord.') ||
    lower === 'send_message' ||
    lower === 'reply' ||
    lower === 'react' ||
    lower === 'edit_message'
  ) {
    return '💬'
  }
  if (lower.includes('.') || lower === 'call_mcp_tool') {
    return '🔌'
  }
  if (lower === 'update_steps' || lower === 'schedule' || lower === 'manage_task') {
    return '📋'
  }
  if (lower.includes('browser')) {
    return '🌐'
  }
  return '🔧'
}

/**
 * Resolves the display name for a tool call (expanding `call_mcp_tool` to `server.tool`).
 */
export function resolveToolDisplayName(
  toolName: string,
  params?: Record<string, unknown>,
): string {
  if (toolName === 'call_mcp_tool' && params) {
    const server = typeof params.ServerName === 'string' ? params.ServerName.trim() : ''
    const tool = typeof params.ToolName === 'string' ? params.ToolName.trim() : ''
    if (server && tool) return `${server}.${tool}`
    if (tool) return tool
    if (server) return server
  }
  return toolName
}

const FILE_PARAM_KEYS = new Set([
  'Path',
  'TargetFile',
  'AbsolutePath',
  'SearchPath',
  'File',
  'path',
  'file_path',
])

/**
 * Extracts a concise, human-readable target/argument summary for a tool trail entry.
 */
export function formatToolTrailTarget(
  toolName: string,
  params?: Record<string, unknown>,
  cwd?: string,
  maxLen = 68,
): string {
  if (!params || Object.keys(params).length === 0) return ''

  if (toolName === 'call_mcp_tool') {
    const inner =
      params.Arguments && typeof params.Arguments === 'object'
        ? (params.Arguments as Record<string, unknown>)
        : undefined
    if (!inner) return ''
    const mcpPriority = ['query', 'pr_url', 'text', 'message', 'emoji', 'name', 'chat_id', 'thread_id']
    for (const key of mcpPriority) {
      const val = inner[key]
      if (typeof val === 'string' && val.trim()) {
        return truncateInline(escapeInlineTarget(val), maxLen)
      }
    }
    const first = Object.entries(inner).find(
      ([, v]) => v !== undefined && v !== null && v !== '',
    )
    if (!first) return ''
    const [k, v] = first
    const formatted = typeof v === 'string' ? v : JSON.stringify(v)
    return truncateInline(escapeInlineTarget(`${k}=${formatted}`), maxLen)
  }

  const priorityKeys = [
    'Path',
    'TargetFile',
    'AbsolutePath',
    'File',
    'path',
    'file_path',
    'CommandLine',
    'Query',
    'query',
    'Pattern',
    'pattern',
    'SearchPath',
    'Url',
    'url',
    'Role',
    'role',
    'toolSummary',
    'Description',
    'Action',
    'Name',
  ]

  for (const key of priorityKeys) {
    const val = params[key]
    if (typeof val === 'string' && val.trim()) {
      const display = FILE_PARAM_KEYS.has(key) ? normalizePathTarget(val, cwd) : val
      return truncateInline(escapeInlineTarget(display), maxLen)
    }
  }

  const firstEntry = Object.entries(params).find(
    ([, v]) => v !== undefined && v !== null && v !== '',
  )
  if (!firstEntry) return ''
  const [k, v] = firstEntry
  const formatted = typeof v === 'string' ? v : JSON.stringify(v)
  return truncateInline(escapeInlineTarget(`${k}=${formatted}`), maxLen)
}

/**
 * Trims a raw thinking/thought trace down to its latest ~1-2 readable lines
 * (tail window of `maxLen` chars aligned cleanly to a word boundary).
 */
export function formatThinkingSnippet(raw: string, maxLen = DEFAULT_MAX_THINKING_CHARS): string {
  const clean = compactInline(raw).replace(/^>+\s*/, '')
  if (!clean) return ''
  if (clean.length <= maxLen) return clean

  const sliceStart = clean.length - (maxLen - 1)
  let tail = clean.slice(sliceStart)
  const charBefore = clean[sliceStart - 1]
  // If we cut mid-word, skip to the first space near the start of the tail window.
  if (charBefore && !/\s/.test(charBefore)) {
    const firstSpace = tail.indexOf(' ')
    const maxSkip = Math.min(28, Math.floor(tail.length / 3))
    if (firstSpace > 0 && firstSpace <= maxSkip) {
      tail = tail.slice(firstSpace + 1)
    }
  }
  return `…${tail.trimStart()}`
}

function formatToolTrailLine(entry: ToolTrailEntry): string {
  const icon = entry.state === 'error' ? '❌' : entry.icon
  const target = entry.target ? ` ${entry.target}` : ''
  let suffix = ''
  if (entry.state === 'running') {
    suffix = ' ⏳'
  } else if (
    typeof entry.durationSeconds === 'number' &&
    Number.isFinite(entry.durationSeconds) &&
    entry.durationSeconds >= 1
  ) {
    suffix = ` (${entry.durationSeconds.toFixed(1)}s)`
  }
  return `• ${icon} \`${entry.displayName}\`${target}${suffix}`
}

/**
 * Renders the single live-edited Discord progress card for a subagent thread.
 */
export function formatSubagentLiveFeed(
  state: SubagentLiveFeedSnapshot,
  nowMs = Date.now(),
): string {
  const elapsedSec =
    typeof state.durationSeconds === 'number' && Number.isFinite(state.durationSeconds)
      ? Math.max(0, state.durationSeconds)
      : Math.max(0, (nowMs - state.startedAt) / 1000)
  const durLabel = formatDurationShort(elapsedSec)
  const toolsLabel = formatToolCount(state.toolCount)

  const lines: string[] = []

  if (state.status === 'completed') {
    lines.push(`✅ Done in ${durLabel} (${toolsLabel}) — **${state.role}** (\`${state.id}\`)`)
  } else if (state.status === 'failed') {
    const reason = state.error ? `: ${truncateInline(state.error, 140)}` : ''
    lines.push(
      `❌ Failed${reason} — **${state.role}** (\`${state.id}\`) (${durLabel}, ${toolsLabel})`,
    )
  } else if (state.status === 'cancelled') {
    lines.push(`🛑 Cancelled — **${state.role}** (\`${state.id}\`) (${durLabel}, ${toolsLabel})`)
  } else {
    lines.push(`⏳ **${state.role}** (\`${state.id}\`) · \`${durLabel}\` · ${toolsLabel}`)
    if (state.phase === 'writing') {
      lines.push('> ✍️ Writing response…')
    } else if (state.thinkingSnippet) {
      lines.push(`> 💭 ${state.thinkingSnippet}`)
    } else if (state.toolTrail.length === 0) {
      lines.push('> 💭 Starting up…')
    }
  }

  for (const entry of state.toolTrail) {
    lines.push(formatToolTrailLine(entry))
  }

  let out = lines.join('\n')
  if (out.length > DISCORD_SAFE_LIMIT) {
    out = out.slice(0, DISCORD_SAFE_LIMIT - 1) + '…'
  }
  return out
}

function normalizeToolState(rawState?: string): ToolTrailState | null {
  const upper = rawState?.toUpperCase()
  if (upper === 'ACTIVE' || upper === 'RUNNING' || upper === 'PENDING') return 'running'
  if (upper === 'DONE' || upper === 'COMPLETED' || upper === 'SUCCESS') return 'done'
  if (upper === 'ERROR' || upper === 'FAILED') return 'error'
  if (upper === 'CANCELLED') return 'cancelled'
  return null
}

/**
 * Manages a single throttled, live-edited Discord progress message inside a
 * subagent's dedicated thread, surfacing live thinking snippets, a compact
 * rolling tool trail, elapsed time, and a clean terminal status update.
 */
export class SubagentLiveFeed {
  private readonly subagentId: string
  private readonly role: string
  private readonly threadId: string
  private readonly cwd?: string
  private readonly startedAt: number
  private readonly minEditIntervalMs: number
  private readonly refreshIntervalMs: number
  private readonly maxToolTrail: number
  private readonly maxThinkingChars: number
  private readonly now: () => number
  private readonly sendMessage: SubagentLiveFeedOptions['sendMessage']
  private readonly editMessage: SubagentLiveFeedOptions['editMessage']
  private readonly onError?: (err: unknown) => void
  private readonly tailer: TranscriptThinkingTailer

  private status: LiveFeedStatus = 'running'
  private phase: LiveFeedPhase = 'starting'
  private durationSeconds?: number
  private error?: string
  private summary?: string
  private toolCount = 0
  private readonly toolTrail: ToolTrailEntry[] = []

  private turnMinStepIndex?: number
  private thinkingStepIndex?: number
  private thinkingBuffer = ''
  private thinkingSnippet?: string

  private started = false
  private finalized = false
  private disposed = false
  private initialSendFailed = false
  private messageId: string | null = null
  private lastRendered = ''
  private lastEditAt = 0
  private dirty = false
  private flushing = false
  private flushPromise: Promise<void> | null = null
  private finalizePromise: Promise<void> | null = null
  private throttleTimer: ReturnType<typeof setTimeout> | null = null
  private refreshTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: SubagentLiveFeedOptions) {
    this.subagentId = options.subagentId
    this.role = options.role
    this.threadId = options.threadId
    this.cwd = options.cwd
    this.now = options.now ?? (() => Date.now())
    this.startedAt = options.startedAt ?? this.now()
    this.minEditIntervalMs = Math.max(
      0,
      options.minEditIntervalMs ?? DEFAULT_SUBAGENT_LIVE_FEED_INTERVAL_MS,
    )
    this.refreshIntervalMs = Math.max(0, options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS)
    this.maxToolTrail = Math.max(1, options.maxToolTrail ?? DEFAULT_MAX_TOOL_TRAIL)
    this.maxThinkingChars = Math.max(40, options.maxThinkingChars ?? DEFAULT_MAX_THINKING_CHARS)
    this.sendMessage = options.sendMessage
    this.editMessage = options.editMessage
    this.onError = options.onError
    this.tailer = new TranscriptThinkingTailer(options.brainDir)
  }

  getMessageId(): string | null {
    return this.messageId
  }

  getSnapshot(): SubagentLiveFeedSnapshot {
    return {
      id: this.subagentId,
      role: this.role,
      status: this.status,
      phase: this.phase,
      startedAt: this.startedAt,
      durationSeconds: this.durationSeconds,
      toolCount: this.toolCount,
      thinkingSnippet: this.thinkingSnippet,
      toolTrail: this.toolTrail.map(e => ({ ...e })),
      error: this.error,
      summary: this.summary,
    }
  }

  /**
   * Posts the initial live progress message to the thread and starts the
   * periodic elapsed-time refresh timer.
   */
  start(): Promise<void> {
    if (this.started || this.finalized || this.disposed) {
      return this.flushPromise ?? Promise.resolve()
    }
    this.started = true
    this.dirty = true

    if (this.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => {
        if (this.disposed || this.finalized) return
        this.pollTranscriptThinking()
        const preview = this.render()
        if (preview !== this.lastRendered) {
          this.dirty = true
          this.scheduleFlush()
        }
      }, this.refreshIntervalMs)
      this.refreshTimer.unref?.()
    }

    return this.flush()
  }

  attachConversation(conversationId: string): void {
    if (!conversationId || this.disposed) return
    this.tailer.attach(conversationId, false)
  }

  onStepUpdate(update: AgyStepUpdate): void {
    if (this.finalized || this.disposed) return

    if (update.conversation_id) {
      this.tailer.attach(update.conversation_id, false)
    }

    if (update.step_type === 'user_input' && typeof update.step_index === 'number') {
      this.turnMinStepIndex = update.step_index
      return
    }

    let changed = false

    // 1. Streaming thinking/thought deltas (direct from stream-json if emitted)
    const thinkingDelta =
      typeof update.thinking_delta === 'string' && update.thinking_delta
        ? update.thinking_delta
        : typeof update.thought_delta === 'string' && update.thought_delta
          ? update.thought_delta
          : undefined
    if (thinkingDelta) {
      if (
        update.step_index !== undefined &&
        this.thinkingStepIndex !== undefined &&
        update.step_index !== this.thinkingStepIndex
      ) {
        this.thinkingBuffer = ''
      }
      if (update.step_index !== undefined) {
        this.thinkingStepIndex = update.step_index
      }
      this.thinkingBuffer += thinkingDelta
      if (this.thinkingBuffer.length > MAX_THINKING_BUFFER_CHARS) {
        this.thinkingBuffer = this.thinkingBuffer.slice(-TRIMMED_THINKING_BUFFER_CHARS)
      }
      this.thinkingSnippet = formatThinkingSnippet(this.thinkingBuffer, this.maxThinkingChars)
      this.phase = 'thinking'
      changed = true
    }

    // 2. Full thinking/thought text field (non-delta)
    const fullThinking =
      typeof update.thinking === 'string' && update.thinking.trim()
        ? update.thinking
        : typeof update.thought === 'string' && update.thought.trim()
          ? update.thought
          : undefined
    if (fullThinking) {
      this.thinkingBuffer = fullThinking.slice(-TRIMMED_THINKING_BUFFER_CHARS)
      if (update.step_index !== undefined) {
        this.thinkingStepIndex = update.step_index
      }
      this.thinkingSnippet = formatThinkingSnippet(this.thinkingBuffer, this.maxThinkingChars)
      this.phase = 'thinking'
      changed = true
    }

    // 3. Tool calls (`tool` or `tool_call`)
    if (update.step_type === 'tool' || update.step_type === 'tool_call') {
      const rawName = update.tool_name || update.tool_info?.name || 'tool'
      const displayName = resolveToolDisplayName(rawName, update.tool_info?.parameters)
      const target = formatToolTrailTarget(rawName, update.tool_info?.parameters, this.cwd)
      const state = normalizeToolState(update.state)
      if (state) {
        this.recordToolEvent({
          stepIndex: update.step_index,
          name: rawName,
          displayName,
          icon: getToolIcon(displayName),
          target: target || undefined,
          state,
          durationSeconds: update.duration_seconds,
        })
        if (state === 'running') {
          this.phase = 'tools'
        }
        changed = true
      }
    }

    // 4. Nested native subagent calls
    if (update.step_type === 'subagent') {
      const refs = update.subagent_info?.subagents ?? []
      const target =
        refs.length > 0
          ? refs.map(r => r.role || r.type_name || 'subagent').join(', ')
          : update.tool_name || 'subagent'
      const state = normalizeToolState(update.state)
      if (state) {
        this.recordToolEvent({
          stepIndex: update.step_index,
          name: 'subagent',
          displayName: 'subagent',
          icon: '🤖',
          target: truncateInline(escapeInlineTarget(target), 68),
          state,
          durationSeconds: update.duration_seconds,
        })
        if (state === 'running') {
          this.phase = 'tools'
        }
        changed = true
      }
    }

    // 5. Agent response text streaming
    if (
      update.step_type === 'agent_response' &&
      typeof update.text_delta === 'string' &&
      update.text_delta.length > 0
    ) {
      if (this.phase !== 'writing') {
        this.phase = 'writing'
        changed = true
      }
    }

    // 6. Poll transcript.jsonl for PLANNER_RESPONSE.thinking blocks not emitted over stream-json
    if (this.pollTranscriptThinking()) {
      changed = true
    }

    if (changed) {
      this.dirty = true
      this.scheduleFlush()
    }
  }

  /**
   * Stops interim throttling, waits for any in-flight send/edit, and performs
   * one final edit marking the subagent Done, Failed, or Cancelled.
   */
  finalize(
    outcome: 'completed' | 'failed' | 'cancelled',
    details?: FinalizeFeedDetails,
  ): Promise<void> {
    if (this.finalizePromise) return this.finalizePromise
    if (this.disposed) return Promise.resolve()

    this.finalized = true
    this.clearTimers()

    this.status = outcome
    this.durationSeconds =
      details?.durationSeconds ?? Math.max(0, (this.now() - this.startedAt) / 1000)
    this.error = details?.error
    this.summary = details?.summary
    if (typeof details?.toolCount === 'number' && details.toolCount > this.toolCount) {
      this.toolCount = details.toolCount
    }

    // Settle any in-progress tool indicators cleanly on terminal state.
    for (const entry of this.toolTrail) {
      if (entry.state === 'running') {
        entry.state =
          outcome === 'completed' ? 'done' : outcome === 'failed' ? 'error' : 'cancelled'
      }
    }

    const run = (async () => {
      if (this.flushPromise) {
        try {
          await this.flushPromise
        } catch {}
      }
      if (this.disposed || !this.messageId) return

      const content = this.render()
      if (content === this.lastRendered) return

      try {
        const ok = await this.editMessage(this.threadId, this.messageId, content)
        if (ok) {
          this.lastRendered = content
          this.lastEditAt = this.now()
        }
      } catch (err) {
        this.onError?.(err)
      }
    })()

    this.finalizePromise = run
    return run
  }

  dispose(): void {
    this.disposed = true
    this.clearTimers()
  }

  private render(): string {
    return formatSubagentLiveFeed(this.getSnapshot(), this.now())
  }

  private pollTranscriptThinking(): boolean {
    const entries = this.tailer.poll(this.turnMinStepIndex)
    if (entries.length === 0) return false
    const latest = entries[entries.length - 1]!
    // Prefer newly discovered transcript thinking unless we already streamed newer deltas for this step.
    if (
      this.thinkingStepIndex === undefined ||
      latest.stepIndex >= this.thinkingStepIndex ||
      !this.thinkingSnippet
    ) {
      this.thinkingStepIndex = latest.stepIndex
      this.thinkingBuffer = latest.thinking.slice(-TRIMMED_THINKING_BUFFER_CHARS)
      const nextSnippet = formatThinkingSnippet(this.thinkingBuffer, this.maxThinkingChars)
      if (nextSnippet && nextSnippet !== this.thinkingSnippet) {
        this.thinkingSnippet = nextSnippet
        if (this.phase === 'starting' || this.phase === 'writing') {
          this.phase = 'thinking'
        }
        return true
      }
    }
    return false
  }

  private recordToolEvent(event: ToolTrailEntry): void {
    if (event.state === 'running') {
      // Deduplicate repeated ACTIVE updates for the same step_index + tool name.
      if (event.stepIndex !== undefined) {
        const existing = this.toolTrail.find(
          e => e.state === 'running' && e.stepIndex === event.stepIndex && e.name === event.name,
        )
        if (existing) {
          if (event.target) existing.target = event.target
          existing.displayName = event.displayName
          existing.icon = event.icon
          return
        }
      }
      this.toolCount += 1
      this.toolTrail.push(event)
      if (this.toolTrail.length > this.maxToolTrail) {
        this.toolTrail.splice(0, this.toolTrail.length - this.maxToolTrail)
      }
      return
    }

    // Terminal tool event (done/error/cancelled): update matching running entry if present.
    let match: ToolTrailEntry | undefined
    if (event.stepIndex !== undefined) {
      for (let i = this.toolTrail.length - 1; i >= 0; i--) {
        const candidate = this.toolTrail[i]!
        if (candidate.state === 'running' && candidate.stepIndex === event.stepIndex) {
          match = candidate
          break
        }
      }
    }
    if (!match) {
      for (let i = this.toolTrail.length - 1; i >= 0; i--) {
        const candidate = this.toolTrail[i]!
        if (candidate.state === 'running' && candidate.name === event.name) {
          match = candidate
          break
        }
      }
    }

    if (match) {
      match.state = event.state
      if (typeof event.durationSeconds === 'number') {
        match.durationSeconds = event.durationSeconds
      }
      if (!match.target && event.target) {
        match.target = event.target
      }
      return
    }

    // No prior ACTIVE update was seen (e.g. tool reported only on DONE): append and count.
    this.toolCount += 1
    this.toolTrail.push(event)
    if (this.toolTrail.length > this.maxToolTrail) {
      this.toolTrail.splice(0, this.toolTrail.length - this.maxToolTrail)
    }
  }

  private clearTimers(): void {
    if (this.throttleTimer !== null) {
      clearTimeout(this.throttleTimer)
      this.throttleTimer = null
    }
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
  }

  private scheduleFlush(): void {
    if (
      !this.started ||
      this.finalized ||
      this.disposed ||
      this.flushing ||
      this.initialSendFailed ||
      this.throttleTimer !== null
    ) {
      return
    }

    if (!this.messageId && this.lastEditAt === 0) {
      void this.flush()
      return
    }

    const elapsed = this.now() - this.lastEditAt
    const waitMs = Math.max(0, this.minEditIntervalMs - elapsed)
    if (waitMs === 0) {
      void this.flush()
      return
    }

    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null
      void this.flush()
    }, waitMs)
    this.throttleTimer.unref?.()
  }

  private flush(): Promise<void> {
    if (this.disposed || this.finalized || this.flushing || this.initialSendFailed || !this.dirty) {
      return this.flushPromise ?? Promise.resolve()
    }

    this.flushing = true
    this.dirty = false

    const run = (async () => {
      const content = this.render()
      if (content === this.lastRendered) return

      if (!this.messageId) {
        try {
          const msgId = await this.sendMessage(this.threadId, content)
          if (msgId) {
            this.messageId = msgId
            this.lastRendered = content
            this.lastEditAt = this.now()
          } else {
            this.initialSendFailed = true
          }
        } catch (err) {
          this.initialSendFailed = true
          this.onError?.(err)
        }
        return
      }

      try {
        const ok = await this.editMessage(this.threadId, this.messageId, content)
        if (ok) {
          this.lastRendered = content
          this.lastEditAt = this.now()
        }
      } catch (err) {
        this.onError?.(err)
      }
    })()

    this.flushPromise = run
    return run.finally(() => {
      this.flushing = false
      if (this.flushPromise === run) {
        this.flushPromise = null
      }
      if (!this.disposed && !this.finalized && !this.initialSendFailed && this.dirty) {
        this.scheduleFlush()
      }
    })
  }
}
