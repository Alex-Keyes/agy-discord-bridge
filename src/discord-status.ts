import type { ChatSessionStatus } from './agy-session.ts'
import type { SubagentManager, SubagentRecord } from './subagent-manager.ts'

export interface DiscordStatusBoardDeps {
  enabled: boolean
  subagents: SubagentManager
  sendStatusMessage(chatId: string, content: string): Promise<string | null>
  editStatusMessage(chatId: string, messageId: string, content: string): Promise<boolean>
  minEditIntervalMs?: number
  refreshIntervalMs?: number
  now?: () => number
}

interface ChannelBoardState {
  messageId: string | null
  trackedIds: Set<string>
  lastRendered: string
  lastSentAt: number
  pendingFlush: boolean
  flushing: boolean
  flushTimer: ReturnType<typeof setTimeout> | null
  refreshTimer: ReturnType<typeof setInterval> | null
}

const DISCORD_SAFE_LIMIT = 1950

export function formatDurationShort(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const mins = Math.floor(s / 60)
  const rem = s % 60
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
}

function truncateLine(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, maxLen - 1) + '…'
}

export function formatBusySessionNotice(
  status: Pick<
    ChatSessionStatus,
    'activeTurnStartedAt' | 'lastActivityAt' | 'currentActivity' | 'queued'
  >,
  queuePosition: number,
  nowMs = Date.now(),
): string {
  const details: string[] = []
  if (status.activeTurnStartedAt) {
    details.push(`\`${formatDurationShort((nowMs - status.activeTurnStartedAt) / 1000)}\``)
  }
  if (status.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((nowMs - status.lastActivityAt) / 1000))
    if (idleSec >= 10) {
      details.push(`last activity \`${formatDurationShort(idleSec)}\` ago`)
    }
  }
  const meta = details.length > 0 ? ` (${details.join(', ')})` : ''
  const activity = status.currentActivity
    ? ` — \`${truncateLine(status.currentActivity, 72)}\``
    : ''
  const pos = queuePosition > 1 ? ` (#${queuePosition} in queue)` : ''
  return (
    `⏳ Still working on the previous turn${meta}${activity}.\n` +
    `Your message is queued${pos} and will run next — send \`!agy stop\` to interrupt now.`
  )
}

export function formatBusyThreadWorkerNotice(
  worker: Pick<
    SubagentRecord,
    'id' | 'role' | 'status' | 'startedAt' | 'lastActivityAt' | 'toolCount' | 'currentActivity'
  >,
  nowMs = Date.now(),
): string {
  if (worker.status === 'queued') {
    return (
      `🕒 **${worker.role}** (\`${worker.id}\`) is queued to start in this thread.\n` +
      `Your message is queued to run right after it finishes — send \`!agy stop\` to cancel it now.`
    )
  }
  const details: string[] = []
  if (worker.startedAt) {
    details.push(`\`${formatDurationShort((nowMs - worker.startedAt) / 1000)}\``)
  }
  if (worker.toolCount > 0) {
    details.push(`${worker.toolCount} tool${worker.toolCount === 1 ? '' : 's'}`)
  }
  if (worker.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((nowMs - worker.lastActivityAt) / 1000))
    if (idleSec >= 10) {
      details.push(`last activity \`${formatDurationShort(idleSec)}\` ago`)
    }
  }
  const meta = details.length > 0 ? ` (${details.join(', ')})` : ''
  const activity = worker.currentActivity
    ? ` — \`${truncateLine(worker.currentActivity, 72)}\``
    : ''
  return (
    `⏳ **${worker.role}** (\`${worker.id}\`) is currently working in this thread${meta}${activity}.\n` +
    `Your message is queued to run right after it finishes — send \`!agy stop\` to interrupt it now.`
  )
}

export function formatDiscordStatusBoard(params: {
  running: SubagentRecord[]
  queued: SubagentRecord[]
  finished: SubagentRecord[]
  maxConcurrent: number
  nowMs?: number
}): string {
  const { running, queued, finished, maxConcurrent } = params
  const nowMs = params.nowMs ?? Date.now()
  const active = running.length > 0 || queued.length > 0

  const header = active
    ? `🧵 **Subagents** (\`${running.length}/${maxConcurrent}\` running${queued.length > 0 ? ` · \`${queued.length}\` queued` : ''})`
    : `✅ **Subagents complete** (${finished.length} task${finished.length === 1 ? '' : 's'})`

  const lines: string[] = [header]

  for (const r of running) {
    const elapsed = r.startedAt ? formatDurationShort((nowMs - r.startedAt) / 1000) : '0s'
    const threadLink = r.threadId ? ` → <#${r.threadId}>` : ''
    const tools = r.toolCount > 0 ? `, ${r.toolCount} tool${r.toolCount === 1 ? '' : 's'}` : ''
    const activity = r.currentActivity ? ` — \`${truncateLine(r.currentActivity, 72)}\`` : ''
    lines.push(`- ⏳ \`${r.id}\` **${r.role}** (\`${elapsed}\`${tools})${threadLink}${activity}`)
  }

  for (let i = 0; i < queued.length; i++) {
    const r = queued[i]!
    const threadLink = r.threadId ? ` → <#${r.threadId}>` : ''
    lines.push(`- 🕒 \`#${i + 1}\` \`${r.id}\` **${r.role}**${threadLink} — queued`)
  }

  for (const r of finished.slice(0, 8)) {
    const icon = r.status === 'completed' ? '✅' : r.status === 'failed' ? '❌' : '🚫'
    const dur =
      typeof r.durationSeconds === 'number' ? ` (\`${formatDurationShort(r.durationSeconds)}\`)` : ''
    const threadLink = r.threadId ? ` → <#${r.threadId}>` : ''
    const note = r.summary || r.error || r.status
    lines.push(`- ${icon} \`${r.id}\` **${r.role}**${dur}${threadLink} — ${truncateLine(note, 90)}`)
  }

  let out = lines.join('\n')
  if (out.length > DISCORD_SAFE_LIMIT) {
    out = out.slice(0, DISCORD_SAFE_LIMIT - 1) + '…'
  }
  return out
}

/**
 * Maintains a single live-updating Discord status message per channel whenever
 * one or more background subagents are active, showing running workers, queued
 * positions, live tool activity, thread links, and final completion summaries.
 */
export class DiscordSubagentStatusBoard {
  private readonly deps: DiscordStatusBoardDeps
  private readonly minEditIntervalMs: number
  private readonly refreshIntervalMs: number
  private readonly now: () => number
  private readonly boards = new Map<string, ChannelBoardState>()
  private disposed = false

  constructor(deps: DiscordStatusBoardDeps) {
    this.deps = deps
    this.minEditIntervalMs = deps.minEditIntervalMs ?? 3000
    this.refreshIntervalMs = deps.refreshIntervalMs ?? 12_000
    this.now = deps.now ?? (() => Date.now())
  }

  notifyChange(chatId?: string): void {
    if (!this.deps.enabled || this.disposed) return
    if (chatId) {
      this.scheduleUpdate(chatId)
      return
    }
    const summary = this.deps.subagents.getSummary()
    const chatIds = new Set<string>([
      ...this.boards.keys(),
      ...summary.running.map(r => r.chatId),
      ...summary.queued.map(r => r.chatId),
    ])
    for (const id of chatIds) {
      this.scheduleUpdate(id)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const board of this.boards.values()) {
      if (board.flushTimer) clearTimeout(board.flushTimer)
      if (board.refreshTimer) clearInterval(board.refreshTimer)
    }
    this.boards.clear()
  }

  private getOrCreateBoard(chatId: string): ChannelBoardState | null {
    const existing = this.boards.get(chatId)
    if (existing) return existing

    const summary = this.deps.subagents.getSummary(chatId)
    if (summary.running.length === 0 && summary.queued.length === 0) {
      return null
    }

    const board: ChannelBoardState = {
      messageId: null,
      trackedIds: new Set(),
      lastRendered: '',
      lastSentAt: 0,
      pendingFlush: false,
      flushing: false,
      flushTimer: null,
      refreshTimer: null,
    }
    this.boards.set(chatId, board)
    return board
  }

  private scheduleUpdate(chatId: string, forceImmediate = false): void {
    const board = this.getOrCreateBoard(chatId)
    if (!board) return

    const summary = this.deps.subagents.getSummary(chatId)
    for (const r of summary.running) board.trackedIds.add(r.id)
    for (const r of summary.queued) board.trackedIds.add(r.id)

    const isWaveFinished = summary.running.length === 0 && summary.queued.length === 0
    this.syncRefreshTimer(chatId, board, !isWaveFinished)

    if (board.flushing) {
      board.pendingFlush = true
      return
    }

    const elapsedSinceLast = this.now() - board.lastSentAt
    const shouldFlushNow =
      forceImmediate ||
      board.messageId === null ||
      isWaveFinished ||
      elapsedSinceLast >= this.minEditIntervalMs

    if (shouldFlushNow) {
      if (board.flushTimer) {
        clearTimeout(board.flushTimer)
        board.flushTimer = null
      }
      void this.flush(chatId, board)
      return
    }

    if (!board.flushTimer) {
      const waitMs = Math.max(50, this.minEditIntervalMs - elapsedSinceLast)
      board.flushTimer = setTimeout(() => {
        board.flushTimer = null
        if (!this.disposed) {
          void this.flush(chatId, board)
        }
      }, waitMs)
    }
  }

  private syncRefreshTimer(chatId: string, board: ChannelBoardState, active: boolean): void {
    if (active && !board.refreshTimer && this.refreshIntervalMs > 0) {
      board.refreshTimer = setInterval(() => {
        if (!this.disposed) {
          this.scheduleUpdate(chatId)
        }
      }, this.refreshIntervalMs)
      board.refreshTimer.unref?.()
    } else if (!active && board.refreshTimer) {
      clearInterval(board.refreshTimer)
      board.refreshTimer = null
    }
  }

  private async flush(chatId: string, board: ChannelBoardState): Promise<void> {
    if (this.disposed || board.flushing) return
    board.flushing = true
    board.pendingFlush = false

    try {
      const summary = this.deps.subagents.getSummary(chatId)
      for (const r of summary.running) board.trackedIds.add(r.id)
      for (const r of summary.queued) board.trackedIds.add(r.id)

      const finished = summary.recent.filter(r => board.trackedIds.has(r.id))
      const isWaveFinished = summary.running.length === 0 && summary.queued.length === 0

      if (isWaveFinished && finished.length === 0 && !board.messageId) {
        this.cleanupBoard(chatId, board)
        return
      }

      const content = formatDiscordStatusBoard({
        running: summary.running,
        queued: summary.queued,
        finished,
        maxConcurrent: summary.maxConcurrent,
        nowMs: this.now(),
      })

      if (content !== board.lastRendered) {
        if (!board.messageId) {
          const msgId = await this.deps.sendStatusMessage(chatId, content).catch(() => null)
          if (msgId) {
            board.messageId = msgId
            board.lastRendered = content
            board.lastSentAt = this.now()
          }
        } else {
          const ok = await this.deps
            .editStatusMessage(chatId, board.messageId, content)
            .catch(() => false)
          if (ok) {
            board.lastRendered = content
            board.lastSentAt = this.now()
          }
        }
      }

      if (isWaveFinished) {
        this.cleanupBoard(chatId, board)
      }
    } finally {
      board.flushing = false
      if (!this.disposed && board.pendingFlush && this.boards.get(chatId) === board) {
        board.pendingFlush = false
        this.scheduleUpdate(chatId)
      }
    }
  }

  private cleanupBoard(chatId: string, board: ChannelBoardState): void {
    if (board.flushTimer) {
      clearTimeout(board.flushTimer)
      board.flushTimer = null
    }
    if (board.refreshTimer) {
      clearInterval(board.refreshTimer)
      board.refreshTimer = null
    }
    if (this.boards.get(chatId) === board) {
      this.boards.delete(chatId)
    }
  }
}
