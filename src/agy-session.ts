import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import {
  AgyAuthRequiredError,
  isAuthErrorText,
  isAuthPromptStderrLine,
  isAuthRequiredError,
} from './auth-guard.ts'
import {
  ensureStateDir,
  getStateDir,
  getStatePaths,
  type GroupPolicy,
  type PermissionMode,
  type RuntimeConfig,
} from './config.ts'
import {
  type AgyStepUpdate,
  type AgyUsage,
  TerminalStreamLogger,
  type TurnDisplayMeta,
  formatToolSummary,
} from './stream-logger.ts'
import { cleanAgentResponse } from './response-policy.ts'

export type { TurnDisplayMeta } from './stream-logger.ts'

export interface ChatSessionStatus {
  chatId: string
  channelLabel?: string
  cwd: string
  permissionMode: PermissionMode
  conversationId?: string
  running: boolean
  busy: boolean
  queued: number
  currentActivity?: string
  lastPreview?: string
  activeTurnStartedAt?: number
  lastActivityAt?: number
  uptimeSeconds?: number
}

export interface SavedSession {
  conversationId: string
  cwd: string
  permissionMode?: PermissionMode
  updatedAt: string
}

type SessionStore = Record<string, SavedSession>

interface AgyInitEvent {
  event: 'init'
  conversation_id?: string
}

interface AgyStepUpdateEvent {
  event: 'step_update'
  step_update?: AgyStepUpdate
}

interface AgyResultEvent {
  event: 'result'
  result?: {
    conversation_id?: string
    status?: string
    response?: string
    error?: string
    duration_seconds?: number
    num_turns?: number
    usage?: AgyUsage
  }
}

type AgyEvent = AgyInitEvent | AgyStepUpdateEvent | AgyResultEvent | { event: string }

export interface TurnResult {
  response: string
  conversationId?: string
  status: string
  durationSeconds?: number
  /** True if the agent already delivered a reply via the `discord` MCP `reply` tool during this turn. */
  repliedViaTool: boolean
}

export interface SendTurnOptions {
  /** Invoked right when this turn is dequeued and sent to `agy`. */
  onStart?: () => void
  /** Invoked whenever `agy` streams an `agent_response` text delta during this turn. */
  onTextDelta?: (delta: string, stepIndex?: number) => void
  /** Invoked immediately if the agent calls the `discord` MCP `reply` tool during this turn. */
  onRepliedViaTool?: () => void
}

interface PendingTurn {
  prompt: string
  displayMeta?: TurnDisplayMeta
  onStart?: () => void
  onTextDelta?: (delta: string, stepIndex?: number) => void
  onRepliedViaTool?: () => void
  resolve: (result: TurnResult) => void
  reject: (err: Error) => void
  textBuffer: string
  repliedViaTool: boolean
}

/**
 * Selects which channel sessions to pre-warm at bridge startup so primary
 * channels avoid cold-start CLI/MCP latency on the first message.
 */
export function selectPrewarmChannels(
  groups: Record<string, GroupPolicy>,
  savedSessions: Readonly<Record<string, SavedSession>>,
  options?: { explicitChannels?: string[]; maxChannels?: number },
): string[] {
  const explicit = (options?.explicitChannels ?? []).map(s => s.trim()).filter(Boolean)
  if (explicit.length > 0) {
    return [...new Set(explicit)]
  }

  const maxChannels = Math.max(0, Math.floor(options?.maxChannels ?? 3))
  if (maxChannels === 0) return []

  const channelIds = Object.keys(groups)
  if (channelIds.length === 0) return []

  const scored = channelIds.map(id => {
    const policy = groups[id]!
    const saved = savedSessions[id]
    const updatedMs = saved?.updatedAt ? Date.parse(saved.updatedAt) : Number.NaN
    const hasRecentSession = Number.isFinite(updatedMs)
    const isDedicated = policy.requireMention === false
    return {
      id,
      hasRecentSession,
      updatedMs: hasRecentSession ? updatedMs : -1,
      isDedicated,
    }
  })

  scored.sort((a, b) => {
    if (a.hasRecentSession !== b.hasRecentSession) {
      return a.hasRecentSession ? -1 : 1
    }
    if (a.hasRecentSession && b.hasRecentSession && a.updatedMs !== b.updatedMs) {
      return b.updatedMs - a.updatedMs
    }
    if (a.isDedicated !== b.isDedicated) {
      return a.isDedicated ? -1 : 1
    }
    return a.id.localeCompare(b.id)
  })

  return scored.slice(0, maxChannels).map(s => s.id)
}

function loadStore(stateDir: string): SessionStore {
  ensureStateDir(stateDir)
  const { sessionsFile } = getStatePaths(stateDir)
  if (!existsSync(sessionsFile)) return {}
  try {
    return JSON.parse(readFileSync(sessionsFile, 'utf8')) as SessionStore
  } catch {
    return {}
  }
}

function saveStore(store: SessionStore, stateDir: string): void {
  ensureStateDir(stateDir)
  const { sessionsFile } = getStatePaths(stateDir)
  const tmp = `${sessionsFile}.tmp`
  writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, sessionsFile)
}

class ChatSession {
  readonly chatId: string
  cwd: string
  permissionMode: PermissionMode
  conversationId?: string

  private readonly runtime: RuntimeConfig
  private readonly extraAddDirs: string[]
  private readonly onPersist: (session: SavedSession) => void
  private readonly onAuthRequired?: (chatId: string, err: AgyAuthRequiredError) => void
  private readonly onAuthRecovered?: () => void
  private readonly onStateChange?: () => void
  private readonly spawnProcess?: (cmd: string[], cwd: string) => Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  private readonly streamLogger: TerminalStreamLogger

  private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | null = null
  private queue: PendingTurn[] = []
  private activeTurn: PendingTurn | null = null
  private stderrLines: string[] = []
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  private startedAt: number | null = null
  private channelLabel?: string
  private currentActivity?: string
  private lastPreview?: string
  private activeTurnStartedAt?: number
  private lastActivityAt?: number

  constructor(
    chatId: string,
    runtime: RuntimeConfig,
    extraAddDirs: string[],
    saved: SavedSession | undefined,
    onPersist: (session: SavedSession) => void,
    hooks?: {
      onAuthRequired?: (chatId: string, err: AgyAuthRequiredError) => void
      onAuthRecovered?: () => void
      onStateChange?: () => void
      writeLog?: (chunk: string) => void
      spawnProcess?: (cmd: string[], cwd: string) => Bun.Subprocess<'pipe', 'pipe', 'pipe'>
    },
  ) {
    this.chatId = chatId
    this.runtime = runtime
    this.extraAddDirs = extraAddDirs
    this.cwd = saved?.cwd ?? runtime.defaultCwd
    this.permissionMode = saved?.permissionMode ?? runtime.permissionMode
    this.conversationId = saved?.conversationId
    this.onPersist = onPersist
    this.onAuthRequired = hooks?.onAuthRequired
    this.onAuthRecovered = hooks?.onAuthRecovered
    this.onStateChange = hooks?.onStateChange
    this.spawnProcess = hooks?.spawnProcess
    this.streamLogger = new TerminalStreamLogger({
      enabled: runtime.streamLog,
      showThinking: runtime.showThinking,
      ...(hooks?.writeLog ? { write: hooks.writeLog, color: true } : {}),
    })
    if (this.conversationId) {
      this.streamLogger.attachConversation(this.conversationId, true)
    }
  }

  getStatus(): ChatSessionStatus {
    return {
      chatId: this.chatId,
      channelLabel: this.channelLabel,
      cwd: this.cwd,
      permissionMode: this.permissionMode,
      conversationId: this.conversationId,
      running: this.proc !== null,
      busy: this.activeTurn !== null,
      queued: this.queue.length,
      currentActivity: this.currentActivity,
      lastPreview: this.lastPreview,
      activeTurnStartedAt: this.activeTurnStartedAt,
      lastActivityAt: this.lastActivityAt,
      uptimeSeconds: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : undefined,
    }
  }

  canAcceptSeed(): boolean {
    return (
      !this.conversationId &&
      this.proc === null &&
      this.activeTurn === null &&
      this.queue.length === 0
    )
  }

  applySeed(saved: SavedSession): void {
    this.conversationId = saved.conversationId
    if (saved.cwd) this.cwd = saved.cwd
    if (saved.permissionMode) this.permissionMode = saved.permissionMode
    this.streamLogger.attachConversation(saved.conversationId, true)
    this.onStateChange?.()
  }

  markRepliedViaTool(): void {
    if (this.activeTurn) {
      this.activeTurn.repliedViaTool = true
      this.noteActivity()
      try {
        this.activeTurn.onRepliedViaTool?.()
      } catch {}
    }
  }

  /**
   * Spawns the underlying `agy` process early (before a message arrives) so the
   * first message avoids CLI/MCP cold-start latency.
   */
  prewarm(channelLabel?: string): boolean {
    if (channelLabel && !this.channelLabel) {
      this.channelLabel = channelLabel
    }
    if (this.proc !== null) return false
    try {
      this.ensureProcess()
      if (!this.activeTurn && this.queue.length === 0) {
        this.armIdleTimer()
      }
      this.onStateChange?.()
      return true
    } catch (err) {
      console.warn(`[agy:${this.chatId}] Pre-warm failed:`, err)
      return false
    }
  }

  logDeliveryOutcome(outcome: string, isSilent = false): void {
    this.streamLogger.onDeliveryOutcome(outcome, isSilent)
  }

  async send(
    prompt: string,
    displayMeta?: TurnDisplayMeta,
    options?: SendTurnOptions,
  ): Promise<TurnResult> {
    try {
      return await this.enqueueTurn(prompt, displayMeta, options)
    } catch (err) {
      if (
        this.conversationId &&
        err instanceof Error &&
        !isAuthRequiredError(err) &&
        err.message.includes('exited unexpectedly')
      ) {
        console.warn(`[agy:${this.chatId}] Resume failed for ${this.conversationId}; retrying fresh session`)
        this.conversationId = undefined
        this.streamLogger.resetConversation()
        return await this.enqueueTurn(prompt, displayMeta, options)
      }
      throw err
    }
  }

  private enqueueTurn(
    prompt: string,
    displayMeta?: TurnDisplayMeta,
    options?: SendTurnOptions,
  ): Promise<TurnResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({
        prompt,
        displayMeta,
        onStart: options?.onStart,
        onTextDelta: options?.onTextDelta,
        onRepliedViaTool: options?.onRepliedViaTool,
        resolve,
        reject,
        textBuffer: '',
        repliedViaTool: false,
      })
      this.onStateChange?.()
      this.pumpQueue()
    })
  }

  reset(newCwd?: string, newMode?: PermissionMode): void {
    this.killProcess('Session reset by user')
    this.conversationId = undefined
    this.streamLogger.resetConversation()
    if (newCwd) this.cwd = newCwd
    if (newMode) this.permissionMode = newMode
  }

  stop(): void {
    this.killProcess('Turn cancelled by user')
  }

  dispose(): void {
    this.killProcess('Bridge shutting down')
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
  }

  private formatTimeoutLabel(ms: number): string {
    if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`
    if (ms >= 1000) return `${Math.round(ms / 1000)}s`
    return `${ms}ms`
  }

  private noteActivity(): void {
    if (!this.activeTurn) return
    this.lastActivityAt = Date.now()
    this.resetStallTimer()
  }

  private resetStallTimer(): void {
    this.clearStallTimer()
    const stallMs = this.runtime.turnStallTimeoutMs
    if (!this.activeTurn || stallMs <= 0) return
    this.stallTimer = setTimeout(() => {
      this.handleTurnStall(stallMs)
    }, stallMs)
  }

  private handleTurnStall(stallMs: number): void {
    const turn = this.activeTurn
    if (!turn) return

    this.clearStallTimer()
    this.clearIdleTimer()
    const proc = this.proc
    this.proc = null
    this.startedAt = null
    this.activeTurn = null
    this.activeTurnStartedAt = undefined
    this.lastActivityAt = undefined
    this.currentActivity = undefined

    if (proc) {
      try {
        proc.stdin.end()
      } catch {}
      try {
        proc.kill('SIGTERM')
      } catch {}
    }

    const label = this.formatTimeoutLabel(stallMs)
    if (turn.repliedViaTool) {
      console.warn(
        `[agy:${this.chatId}] Active turn stalled after ${label} (already replied via Discord tool); recovering session and continuing queue.`,
      )
      turn.resolve({
        response: '',
        conversationId: this.conversationId,
        status: 'STALLED_AFTER_REPLY',
        repliedViaTool: true,
      })
    } else {
      console.warn(
        `[agy:${this.chatId}] Active turn stalled (no activity for ${label}); resetting process while keeping conversation ${this.conversationId ?? 'none'}.`,
      )
      turn.reject(
        new Error(
          `Turn stalled (no activity for ${label}). Session process was reset while preserving conversation history.`,
        ),
      )
    }

    this.onStateChange?.()
    if (this.queue.length > 0) {
      this.pumpQueue()
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.runtime.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      if (!this.activeTurn && this.queue.length === 0 && this.proc) {
        console.log(
          `[agy:${this.chatId}] Closing idle process (conversation ${this.conversationId ?? 'none'} saved)`,
        )
        this.killProcess('Idle timeout')
      }
    }, this.runtime.idleTimeoutMs)
  }

  private buildArgs(): string[] {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']

    for (const dir of this.extraAddDirs) {
      args.push('--add-dir', dir)
    }

    if (this.conversationId) {
      args.push('--conversation', this.conversationId)
    }

    const model = this.runtime.coordinatorModel ?? this.runtime.model
    if (model) {
      args.push('--model', model)
    }

    const effort = this.runtime.coordinatorEffort ?? this.runtime.effort
    if (effort) {
      args.push('--effort', effort)
    }

    switch (this.permissionMode) {
      case 'always-proceed':
        args.push('--settings', JSON.stringify({ toolPermission: 'always-proceed' }))
        break
      case 'accept-edits':
        args.push('--mode', 'accept-edits')
        break
      case 'plan':
        args.push('--mode', 'plan')
        break
      case 'dangerously-skip-permissions':
        args.push('--dangerously-skip-permissions')
        break
      case 'default':
        break
    }

    return args
  }

  private ensureProcess(): Bun.Subprocess<'pipe', 'pipe', 'pipe'> {
    if (this.proc) return this.proc

    const args = this.buildArgs()
    const modelLabel = this.runtime.coordinatorModel ?? this.runtime.model ?? 'default'
    console.log(
      `[agy:${this.chatId}] Spawning ${this.runtime.agyBin} in ${this.cwd} (model=${modelLabel}, mode=${this.permissionMode}, resume=${this.conversationId ?? 'new'})`,
    )

    this.stderrLines = []
    this.startedAt = Date.now()

    const cmd = [this.runtime.agyBin, ...args]
    const proc = this.spawnProcess
      ? this.spawnProcess(cmd, this.cwd)
      : Bun.spawn(cmd, {
          cwd: this.cwd,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          env: process.env,
        })

    this.proc = proc
    void this.readStdout(proc)
    void this.readStderr(proc)
    void this.watchExit(proc)

    return proc
  }

  private pumpQueue(): void {
    if (this.activeTurn || this.queue.length === 0) return

    this.clearIdleTimer()
    const turn = this.queue.shift()!
    this.activeTurn = turn
    const now = Date.now()
    this.activeTurnStartedAt = now
    this.lastActivityAt = now
    if (turn.displayMeta?.channelLabel) {
      this.channelLabel = turn.displayMeta.channelLabel
    }
    if (turn.displayMeta?.preview) {
      this.lastPreview = turn.displayMeta.preview
    }
    this.currentActivity = 'thinking'
    this.resetStallTimer()
    this.onStateChange?.()
    try {
      turn.onStart?.()
    } catch {}

    try {
      const proc = this.ensureProcess()
      this.streamLogger.onTurnStart(turn.displayMeta)
      const payload =
        JSON.stringify({
          event: 'user',
          message: { content: turn.prompt },
        }) + '\n'
      proc.stdin.write(payload)
      proc.stdin.flush()
    } catch (err) {
      this.clearStallTimer()
      this.activeTurn = null
      this.activeTurnStartedAt = undefined
      this.lastActivityAt = undefined
      this.currentActivity = undefined
      this.onStateChange?.()
      turn.reject(err instanceof Error ? err : new Error(String(err)))
      this.pumpQueue()
    }
  }

  private async readStdout(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (this.proc === proc && value && value.length > 0) {
          this.noteActivity()
        }
        buffer += decoder.decode(value, { stream: true })

        let idx = buffer.indexOf('\n')
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) this.handleLine(line)
          idx = buffer.indexOf('\n')
        }
      }
      if (buffer.trim()) this.handleLine(buffer.trim())
    } catch (err) {
      if (this.proc === proc) {
        console.error(`[agy:${this.chatId}] stdout read error:`, err)
      }
    } finally {
      reader.releaseLock()
    }
  }

  private async readStderr(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (this.proc === proc && value && value.length > 0) {
          this.noteActivity()
        }
        buffer += decoder.decode(value, { stream: true })
        let idx = buffer.indexOf('\n')
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) {
            this.stderrLines.push(line)
            if (this.stderrLines.length > 30) this.stderrLines.shift()
            console.error(`[agy:${this.chatId}:stderr] ${line}`)
            if (this.proc === proc && isAuthPromptStderrLine(line)) {
              this.failAuth(line)
              return
            }
          }
          idx = buffer.indexOf('\n')
        }
      }
    } catch {
      // ignore on shutdown
    } finally {
      reader.releaseLock()
    }
  }

  private async watchExit(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    const exitCode = await proc.exited
    if (this.proc !== proc) return

    this.proc = null
    this.startedAt = null
    this.clearIdleTimer()
    this.clearStallTimer()
    this.activeTurnStartedAt = undefined
    this.lastActivityAt = undefined
    this.currentActivity = undefined

    const tail = this.stderrLines.slice(-5).join('\n')
    const isAuthFailure = isAuthErrorText(tail)
    const err = isAuthFailure
      ? new AgyAuthRequiredError(tail)
      : new Error(`agy exited unexpectedly (code ${exitCode})${tail ? `:\n${tail}` : ''}`)

    if (isAuthFailure) {
      this.onAuthRequired?.(this.chatId, err as AgyAuthRequiredError)
    }

    if (this.activeTurn) {
      const failed = this.activeTurn
      this.activeTurn = null
      failed.reject(err)
    }

    if (isAuthFailure) {
      while (this.queue.length > 0) {
        this.queue.shift()!.reject(err)
      }
      this.onStateChange?.()
      return
    }

    this.onStateChange?.()
    if (this.queue.length > 0) {
      this.pumpQueue()
    }
  }

  private handleLine(line: string): void {
    let evt: AgyEvent
    try {
      evt = JSON.parse(line) as AgyEvent
    } catch {
      console.warn(`[agy:${this.chatId}] Non-JSON stdout: ${line.slice(0, 200)}`)
      return
    }

    if (evt.event === 'init') {
      const init = evt as AgyInitEvent
      this.onAuthRecovered?.()
      if (init.conversation_id) {
        this.recordConversationId(init.conversation_id)
        this.streamLogger.attachConversation(init.conversation_id, false)
      }
      return
    }

    if (evt.event === 'step_update') {
      const update = (evt as AgyStepUpdateEvent).step_update
      if (update?.conversation_id) {
        this.recordConversationId(update.conversation_id)
      }
      if (update) {
        this.streamLogger.onStepUpdate(update)
        this.updateActivityFromStep(update)
      }
      if (
        this.activeTurn &&
        update?.step_type === 'agent_response' &&
        typeof update.text_delta === 'string' &&
        update.text_delta.length > 0
      ) {
        this.activeTurn.textBuffer += update.text_delta
        try {
          this.activeTurn.onTextDelta?.(update.text_delta, update.step_index)
        } catch {}
      }
      return
    }

    if (evt.event === 'result') {
      const res = (evt as AgyResultEvent).result
      if (res?.conversation_id) {
        this.recordConversationId(res.conversation_id)
      }

      const turn = this.activeTurn
      this.clearStallTimer()
      this.activeTurn = null
      this.activeTurnStartedAt = undefined
      this.lastActivityAt = undefined
      this.currentActivity = undefined
      this.onStateChange?.()

      if (turn) {
        const status = res?.status ?? 'UNKNOWN'
        const text = cleanAgentResponse(res?.response ?? turn.textBuffer ?? '')

        if (status !== 'SUCCESS' && !text && !turn.repliedViaTool) {
          const rawErr = res?.error || `agy returned status ${status}`
          if (isAuthErrorText(rawErr)) {
            const authErr = new AgyAuthRequiredError(rawErr)
            this.onAuthRequired?.(this.chatId, authErr)
            turn.reject(authErr)
          } else {
            turn.reject(new Error(rawErr))
          }
        } else {
          if (status === 'SUCCESS') {
            this.onAuthRecovered?.()
          }
          const finalText =
            res?.error && status !== 'SUCCESS'
              ? `${text}\n\n_(status: ${status} — ${res.error})_`
              : text
          this.streamLogger.onTurnResult(finalText, res?.usage, res?.duration_seconds)
          turn.resolve({
            response: finalText,
            conversationId: this.conversationId,
            status,
            durationSeconds: res?.duration_seconds,
            repliedViaTool: turn.repliedViaTool,
          })
        }
      }

      if (this.queue.length > 0) {
        this.pumpQueue()
      } else {
        this.armIdleTimer()
      }
    }
  }

  private updateActivityFromStep(update: AgyStepUpdate): void {
    let next = this.currentActivity
    if (update.step_type === 'tool') {
      const name = update.tool_name || update.tool_info?.name || 'tool'
      next =
        update.state === 'ACTIVE'
          ? `⚙ ${formatToolSummary(name, update.tool_info?.parameters)}`
          : `✓ ${name}`
    } else if (update.step_type === 'subagent') {
      const role = update.subagent_info?.subagents?.[0]?.role || update.tool_name || 'subagent'
      next = update.state === 'ACTIVE' ? `🤖 ${role}` : `✓ ${role}`
    } else if (update.step_type === 'agent_response') {
      if (update.text_delta) next = '✍ responding'
      else if (update.thinking_delta) next = '💭 thinking'
    }
    if (next !== this.currentActivity) {
      this.currentActivity = next
      this.onStateChange?.()
    }
  }

  private recordConversationId(id: string): void {
    if (!id) return
    this.conversationId = id
    this.onPersist({
      conversationId: id,
      cwd: this.cwd,
      permissionMode: this.permissionMode,
      updatedAt: new Date().toISOString(),
    })
  }

  private failAuth(detail?: string): void {
    const err = new AgyAuthRequiredError(detail)
    this.killProcess(err)
    this.onAuthRequired?.(this.chatId, err)
  }

  private killProcess(reason: string | Error): void {
    this.clearIdleTimer()
    this.clearStallTimer()
    const proc = this.proc
    this.proc = null
    this.startedAt = null
    this.activeTurnStartedAt = undefined
    this.lastActivityAt = undefined
    this.currentActivity = undefined

    if (proc) {
      try {
        proc.stdin.end()
      } catch {}
      try {
        proc.kill('SIGTERM')
      } catch {}
    }

    const err = reason instanceof Error ? reason : new Error(reason)

    if (this.activeTurn) {
      const turn = this.activeTurn
      this.activeTurn = null
      turn.reject(err)
    }

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!
      queued.reject(err)
    }
    this.onStateChange?.()
  }
}

export interface AgySessionManagerOptions {
  stateDir?: string
  extraAddDirs?: string[]
  onAuthRequired?: (chatId: string, err: AgyAuthRequiredError) => void
  onAuthRecovered?: () => void
  onStateChange?: () => void
  createLogWriter?: (chatId: string) => (chunk: string) => void
  spawnProcess?: (cmd: string[], cwd: string) => Bun.Subprocess<'pipe', 'pipe', 'pipe'>
}

export class AgySessionManager {
  private readonly runtime: RuntimeConfig
  private readonly stateDir: string
  private readonly extraAddDirs: string[]
  private readonly onAuthRequired?: (chatId: string, err: AgyAuthRequiredError) => void
  private readonly onAuthRecovered?: () => void
  private readonly onStateChange?: () => void
  private readonly createLogWriter?: (chatId: string) => (chunk: string) => void
  private readonly spawnProcess?: (cmd: string[], cwd: string) => Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  private readonly store: SessionStore
  private readonly sessions = new Map<string, ChatSession>()

  constructor(runtime: RuntimeConfig, options?: AgySessionManagerOptions) {
    this.runtime = runtime
    this.stateDir = options?.stateDir ?? getStateDir()
    this.extraAddDirs = options?.extraAddDirs ?? []
    this.onAuthRequired = options?.onAuthRequired
    this.onAuthRecovered = options?.onAuthRecovered
    this.onStateChange = options?.onStateChange
    this.createLogWriter = options?.createLogWriter
    this.spawnProcess = options?.spawnProcess
    this.store = loadStore(this.stateDir)
  }

  get(chatId: string): ChatSession {
    let session = this.sessions.get(chatId)
    if (!session) {
      session = new ChatSession(
        chatId,
        this.runtime,
        this.extraAddDirs,
        this.store[chatId],
        saved => {
          this.store[chatId] = saved
          saveStore(this.store, this.stateDir)
        },
        {
          onAuthRequired: this.onAuthRequired,
          onAuthRecovered: this.onAuthRecovered,
          onStateChange: this.onStateChange,
          writeLog: this.createLogWriter ? this.createLogWriter(chatId) : undefined,
          spawnProcess: this.spawnProcess,
        },
      )
      this.sessions.set(chatId, session)
    }
    return session
  }

  getAllStatuses(): ChatSessionStatus[] {
    return [...this.sessions.values()].map(s => s.getStatus())
  }

  getSavedSessions(): Readonly<Record<string, SavedSession>> {
    return this.store
  }

  /**
   * Pre-warms `agy` processes for the given chat IDs so the first message skips
   * cold-start CLI/MCP boot latency. Returns the chat IDs that were started.
   */
  prewarm(chatIds: string[], getChannelLabel?: (chatId: string) => string | undefined): string[] {
    const warmed: string[] = []
    for (const rawId of chatIds) {
      const chatId = rawId.trim()
      if (!chatId) continue
      const session = this.get(chatId)
      if (session.prewarm(getChannelLabel?.(chatId))) {
        warmed.push(chatId)
      }
    }
    return warmed
  }

  /**
   * Seeds a saved conversation ID for a chat/thread (e.g. when a background
   * subagent finishes in a dedicated Discord thread so user follow-ups in that
   * thread seamlessly resume the worker's exact agy conversation).
   */
  seedConversation(chatId: string, saved: SavedSession): void {
    if (!chatId || !saved.conversationId) return
    const existing = this.sessions.get(chatId)
    if (existing) {
      if (!existing.canAcceptSeed()) return
      existing.applySeed(saved)
    }
    this.store[chatId] = saved
    saveStore(this.store, this.stateDir)
  }

  markReplied(chatId: string, parentChannelId?: string | null): void {
    const direct = this.sessions.get(chatId)
    if (direct) {
      direct.markRepliedViaTool()
      return
    }
    if (parentChannelId) {
      this.sessions.get(parentChannelId)?.markRepliedViaTool()
    }
  }

  reset(chatId: string, newCwd?: string, newMode?: PermissionMode): void {
    const session = this.get(chatId)
    session.reset(newCwd, newMode)
    delete this.store[chatId]
    saveStore(this.store, this.stateDir)
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) {
      session.dispose()
    }
    this.sessions.clear()
  }
}
