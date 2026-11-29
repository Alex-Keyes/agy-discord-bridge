import type { ChatSessionStatus } from './agy-session.ts'
import { formatDurationShort } from './discord-status.ts'
import type { SubagentRecord } from './subagent-manager.ts'

export interface DashboardMeta {
  botTag: string
  cwd: string
  permissionMode: string
  mcpUrl: string
  channelCount: number
  subagentsEnabled: boolean
  coordinatorEffort?: string
  subagentEffort?: string
  authExpired: boolean
}

export interface DashboardSnapshot {
  meta: DashboardMeta
  coordinators: ChatSessionStatus[]
  running: SubagentRecord[]
  queued: SubagentRecord[]
  recent: SubagentRecord[]
  maxConcurrent: number
}

export interface DashboardListItem {
  kind: 'coordinator' | 'subagent'
  id: string
  label: string
  logKey: string
  subagentStatus?: SubagentRecord['status']
}

export interface DashboardViewState {
  selectedId: string
  showAllLogs: boolean
  spinnerFrame: number
  logScrollOffset: number
  flashMessage?: string
}

export interface TerminalDashboardDeps {
  getSnapshot(): DashboardSnapshot
  onCancelSubagent(subagentId: string): { cancelled: boolean; message: string }
  onQuit(): void
  stdout?: NodeJS.WriteStream
  stdin?: NodeJS.ReadStream
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const MAX_LOG_LINES = 250
const ANSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

function stripAnsi(s: string): string {
  return s.replace(ANSI_REGEX, '')
}

function visibleLength(s: string): number {
  return stripAnsi(s).length
}

function truncateVisible(s: string, maxCols: number): string {
  if (maxCols <= 0) return ''
  if (visibleLength(s) <= maxCols) return s
  let out = ''
  let vis = 0
  let i = 0
  const target = Math.max(0, maxCols - 1)
  while (i < s.length && vis < target) {
    if (s[i] === '\x1b' && s[i + 1] === '[') {
      const end = s.indexOf('m', i)
      if (end !== -1) {
        out += s.slice(i, end + 1)
        i = end + 1
        continue
      }
    }
    out += s[i]
    vis++
    i++
  }
  return out + '\x1b[0m…'
}

function padRightVisible(s: string, width: number): string {
  const vis = visibleLength(s)
  if (vis >= width) return truncateVisible(s, width)
  return s + ' '.repeat(width - vis)
}

function formatLineBuffer(existing: string[], partial: string, chunk: string): {
  lines: string[]
  partial: string
} {
  const combined = partial + chunk.replace(/\r/g, '')
  const parts = combined.split('\n')
  const nextPartial = parts.pop() ?? ''
  for (const line of parts) {
    existing.push(line)
  }
  if (existing.length > MAX_LOG_LINES) {
    existing.splice(0, existing.length - MAX_LOG_LINES)
  }
  return { lines: existing, partial: nextPartial }
}

export function buildDashboardItems(snapshot: DashboardSnapshot): DashboardListItem[] {
  const items: DashboardListItem[] = [
    {
      kind: 'coordinator',
      id: '__coordinator__',
      label: 'Coordinator (all channels)',
      logKey: '__coordinator__',
    },
  ]

  for (const r of snapshot.running) {
    items.push({
      kind: 'subagent',
      id: r.id,
      label: `${r.id} · ${r.role}`,
      logKey: r.id,
      subagentStatus: r.status,
    })
  }
  for (const r of snapshot.queued) {
    items.push({
      kind: 'subagent',
      id: r.id,
      label: `${r.id} · ${r.role}`,
      logKey: r.id,
      subagentStatus: r.status,
    })
  }
  for (const r of snapshot.recent.slice(0, 6)) {
    items.push({
      kind: 'subagent',
      id: r.id,
      label: `${r.id} · ${r.role}`,
      logKey: r.id,
      subagentStatus: r.status,
    })
  }

  return items
}

export function renderDashboardFrame(params: {
  snapshot: DashboardSnapshot
  state: DashboardViewState
  logLines: string[]
  cols: number
  rows: number
  nowMs?: number
}): string {
  const { snapshot, state, logLines } = params
  const cols = Math.max(40, params.cols)
  const rows = Math.max(14, params.rows)
  const nowMs = params.nowMs ?? Date.now()
  const spin = SPINNER[state.spinnerFrame % SPINNER.length]!
  const hr = `\x1b[2m${'─'.repeat(cols)}\x1b[0m`

  const out: string[] = []

  // 1. Header bar
  const botBadge = `\x1b[1;36m⚡ agy-discord-bridge\x1b[0m \x1b[1m${snapshot.meta.botTag || 'connecting…'}\x1b[0m`
  const authBadge = snapshot.meta.authExpired ? ' \x1b[1;31m[AUTH EXPIRED]\x1b[0m' : ''
  const workerCount = `\x1b[1;35mSubagents ${snapshot.running.length}/${snapshot.maxConcurrent}\x1b[0m${
    snapshot.queued.length > 0 ? ` \x1b[33m(+${snapshot.queued.length} queued)\x1b[0m` : ''
  }`
  const leftHead = `${botBadge}${authBadge}`
  const gap = Math.max(2, cols - visibleLength(leftHead) - visibleLength(workerCount))
  out.push(truncateVisible(`${leftHead}${' '.repeat(gap)}${workerCount}`, cols))

  const effortInfo = snapshot.meta.subagentsEnabled
    ? `coord=${snapshot.meta.coordinatorEffort ?? 'default'} · worker=${snapshot.meta.subagentEffort ?? 'default'}`
    : 'subagents=off'
  out.push(
    truncateVisible(
      `\x1b[2mCWD: ${snapshot.meta.cwd}  |  Mode: ${snapshot.meta.permissionMode}  |  ${effortInfo}  |  Channels: ${snapshot.meta.channelCount}\x1b[0m`,
      cols,
    ),
  )
  out.push(hr)

  // 2. Coordinator section
  const coordSelected = state.selectedId === '__coordinator__'
  const coordPrefix = coordSelected ? '\x1b[1;36m▸\x1b[0m ' : '  '
  const workingCoords = snapshot.coordinators.filter(c => c.busy)
  const warmCoords = snapshot.coordinators.filter(c => c.running)
  const coordSummary =
    workingCoords.length > 0
      ? `\x1b[32m● ${workingCoords.length} working\x1b[0m`
      : warmCoords.length > 0
        ? `\x1b[36m○ ${warmCoords.length} warm\x1b[0m`
        : `\x1b[2m○ idle\x1b[0m`
  out.push(
    truncateVisible(
      `${coordPrefix}\x1b[1mCOORDINATOR\x1b[0m  ${coordSummary}${
        coordSelected ? '  \x1b[2m(selected)\x1b[0m' : ''
      }`,
      cols,
    ),
  )

  const visibleCoords = snapshot.coordinators.slice(0, 3)
  if (visibleCoords.length === 0) {
    out.push(truncateVisible(`    \x1b[2mWaiting for Discord messages…\x1b[0m`, cols))
  } else {
    for (const c of visibleCoords) {
      const label = c.channelLabel ?? c.chatId
      const stateBadge = c.busy
        ? `\x1b[32m${spin} working ${
            c.activeTurnStartedAt ? formatDurationShort((nowMs - c.activeTurnStartedAt) / 1000) : '0s'
          }\x1b[0m`
        : c.running
          ? '\x1b[36m○ idle\x1b[0m'
          : '\x1b[2m· stopped\x1b[0m'
      const queuedNote = c.queued > 0 ? ` \x1b[33m(${c.queued} queued)\x1b[0m` : ''
      const act = c.currentActivity
        ? ` — \x1b[33m${c.currentActivity}\x1b[0m`
        : c.lastPreview
          ? ` — \x1b[2m"${c.lastPreview.slice(0, 48)}"\x1b[0m`
          : ''
      const conv = c.conversationId ? `\x1b[2m${c.conversationId.slice(0, 8)}\x1b[0m ` : ''
      out.push(truncateVisible(`    ${conv}\x1b[1m${label}\x1b[0m  ${stateBadge}${queuedNote}${act}`, cols))
    }
  }

  out.push(hr)

  // 3. Subagents section
  const recentShown = snapshot.recent.slice(0, 6)
  out.push(
    truncateVisible(
      `\x1b[1mSUBAGENTS\x1b[0m  \x1b[2m(${snapshot.running.length} running · ${snapshot.queued.length} queued · ${snapshot.recent.length} recent)\x1b[0m`,
      cols,
    ),
  )

  const maxSubagentRows = Math.max(3, Math.min(10, Math.floor((rows - 10) * 0.45)))
  const subagentLines: string[] = []

  if (
    snapshot.running.length === 0 &&
    snapshot.queued.length === 0 &&
    recentShown.length === 0
  ) {
    subagentLines.push(`  \x1b[2mNo active or recent subagents yet.\x1b[0m`)
  } else {
    for (const r of snapshot.running) {
      const sel = state.selectedId === r.id
      const ptr = sel ? '\x1b[1;36m▸\x1b[0m' : ' '
      const elapsed = r.startedAt ? formatDurationShort((nowMs - r.startedAt) / 1000) : '0s'
      const ch = r.channelLabel ?? r.chatId
      const thread = r.threadId ? ' 🧵' : ''
      const tools = r.toolCount > 0 ? ` · ${r.toolCount}t` : ''
      const act = r.currentActivity ? ` — \x1b[33m${r.currentActivity}\x1b[0m` : ''
      const idStyle = sel ? '\x1b[1;36m' : '\x1b[35m'
      subagentLines.push(
        `${ptr} \x1b[32m${spin}\x1b[0m ${idStyle}${r.id}\x1b[0m \x1b[1m${r.role}\x1b[0m \x1b[2m[${ch}${thread} · ${elapsed}${tools}]\x1b[0m${act}`,
      )
    }
    for (let i = 0; i < snapshot.queued.length; i++) {
      const r = snapshot.queued[i]!
      const sel = state.selectedId === r.id
      const ptr = sel ? '\x1b[1;36m▸\x1b[0m' : ' '
      const ch = r.channelLabel ?? r.chatId
      subagentLines.push(
        `${ptr} \x1b[33m🕒\x1b[0m \x1b[33m${r.id}\x1b[0m \x1b[1m${r.role}\x1b[0m \x1b[2m[${ch} · queued #${i + 1}]\x1b[0m`,
      )
    }
    for (const r of recentShown) {
      const sel = state.selectedId === r.id
      const ptr = sel ? '\x1b[1;36m▸\x1b[0m' : ' '
      const icon =
        r.status === 'completed'
          ? '\x1b[32m✓\x1b[0m'
          : r.status === 'failed'
            ? '\x1b[31m✗\x1b[0m'
            : '\x1b[2m⊘\x1b[0m'
      const dur = typeof r.durationSeconds === 'number' ? formatDurationShort(r.durationSeconds) : ''
      const ch = r.channelLabel ?? r.chatId
      const note = (r.summary || r.error || r.status).replace(/\s+/g, ' ')
      const idStyle = sel ? '\x1b[1;36m' : '\x1b[2m'
      subagentLines.push(
        `${ptr} ${icon} ${idStyle}${r.id}\x1b[0m ${r.role} \x1b[2m[${ch}${dur ? ` · ${dur}` : ''}] — ${note}\x1b[0m`,
      )
    }
  }

  for (const line of subagentLines.slice(0, maxSubagentRows)) {
    out.push(truncateVisible(line, cols))
  }

  out.push(hr)

  // 4. Live Log Pane (fills remaining space down to footer)
  const items = buildDashboardItems(snapshot)
  const selectedItem = items.find(i => i.id === state.selectedId) ?? items[0]!
  const logTitle = state.showAllLogs
    ? 'LIVE STREAM · All Agents'
    : `LIVE STREAM · ${selectedItem.label}`
  const scrollHint = state.logScrollOffset > 0 ? `  \x1b[33m[scroll -${state.logScrollOffset}]\x1b[0m` : ''
  out.push(truncateVisible(`\x1b[1;36m${logTitle}\x1b[0m${scrollHint}`, cols))

  const footerRows = 2 // hr + keybindings
  const logHeight = Math.max(2, rows - out.length - footerRows)
  const totalLogs = logLines.length
  const maxOffset = Math.max(0, totalLogs - logHeight)
  const offset = Math.min(Math.max(0, state.logScrollOffset), maxOffset)
  const endIdx = totalLogs - offset
  const startIdx = Math.max(0, endIdx - logHeight)
  const slice = logLines.slice(startIdx, endIdx)

  if (slice.length === 0) {
    out.push(truncateVisible(`\x1b[2m  (no activity logged yet for this view)\x1b[0m`, cols))
    for (let i = 1; i < logHeight; i++) out.push('')
  } else {
    for (let i = 0; i < logHeight; i++) {
      const line = slice[i]
      out.push(line !== undefined ? truncateVisible(line, cols) : '')
    }
  }

  // 5. Footer bar
  out.push(hr)
  const keys =
    '\x1b[2m↑/↓ or j/k\x1b[0m select  ·  \x1b[2ml\x1b[0m toggle all/selected log  ·  \x1b[2m[/]\x1b[0m scroll  ·  \x1b[2mx\x1b[0m cancel worker  ·  \x1b[2mq\x1b[0m quit'
  const footerLine = state.flashMessage
    ? `\x1b[1;33m${state.flashMessage}\x1b[0m  ·  ${keys}`
    : keys
  out.push(truncateVisible(footerLine, cols))

  // Pad every line to clear stale chars without full-screen flicker
  return '\x1b[H' + out.slice(0, rows).map(line => padRightVisible(line, cols)).join('\n')
}

/**
 * Interactive ANSI terminal dashboard showing the live Coordinator status,
 * a selectable list of running/queued/recent Subagents, and a dedicated
 * per-agent live log pane.
 */
export class TerminalDashboard {
  private readonly deps: TerminalDashboardDeps
  private readonly stdout: NodeJS.WriteStream
  private readonly stdin: NodeJS.ReadStream
  private readonly logs = new Map<string, { lines: string[]; partial: string }>()
  private readonly allLogs: { lines: string[]; partial: string } = { lines: [], partial: '' }

  private state: DashboardViewState = {
    selectedId: '__coordinator__',
    showAllLogs: false,
    spinnerFrame: 0,
    logScrollOffset: 0,
  }

  private running = false
  private renderScheduled = false
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private flashTimer: ReturnType<typeof setTimeout> | null = null
  private resizeHandler: (() => void) | null = null
  private keyHandler: ((data: Buffer) => void) | null = null
  private origConsole: {
    log: typeof console.log
    warn: typeof console.warn
    error: typeof console.error
  } | null = null

  constructor(deps: TerminalDashboardDeps) {
    this.deps = deps
    this.stdout = deps.stdout ?? process.stdout
    this.stdin = deps.stdin ?? process.stdin
  }

  get isActive(): boolean {
    return this.running
  }

  start(): void {
    if (this.running) return
    this.running = true

    // Switch to alternate screen buffer and hide cursor
    this.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H')

    // Route console.* into coordinator log buffer so stray prints never break the TUI
    this.origConsole = {
      log: console.log,
      warn: console.warn,
      error: console.error,
    }
    console.log = (...args: unknown[]) => {
      this.appendLog('__coordinator__', `${args.map(String).join(' ')}\n`)
    }
    console.warn = (...args: unknown[]) => {
      this.appendLog('__coordinator__', `\x1b[33m${args.map(String).join(' ')}\x1b[0m\n`)
    }
    console.error = (...args: unknown[]) => {
      this.appendLog('__coordinator__', `\x1b[31m${args.map(String).join(' ')}\x1b[0m\n`)
    }

    if (this.stdin.isTTY) {
      try {
        this.stdin.setRawMode(true)
        this.stdin.resume()
        this.keyHandler = (data: Buffer) => this.handleKey(data.toString('utf8'))
        this.stdin.on('data', this.keyHandler)
      } catch {
        // Non-interactive stdin; dashboard still renders read-only
      }
    }

    this.resizeHandler = () => this.requestRender()
    this.stdout.on('resize', this.resizeHandler)

    this.tickTimer = setInterval(() => {
      this.state.spinnerFrame = (this.state.spinnerFrame + 1) % SPINNER.length
      this.requestRender()
    }, 150)
    this.tickTimer.unref?.()

    this.renderNow()
  }

  stop(): void {
    if (!this.running) return
    this.running = false

    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    if (this.flashTimer) {
      clearTimeout(this.flashTimer)
      this.flashTimer = null
    }
    if (this.resizeHandler) {
      this.stdout.off('resize', this.resizeHandler)
      this.resizeHandler = null
    }
    if (this.keyHandler) {
      this.stdin.off('data', this.keyHandler)
      this.keyHandler = null
      try {
        if (this.stdin.isTTY) this.stdin.setRawMode(false)
        this.stdin.pause()
      } catch {}
    }
    if (this.origConsole) {
      console.log = this.origConsole.log
      console.warn = this.origConsole.warn
      console.error = this.origConsole.error
      this.origConsole = null
    }

    // Restore cursor and exit alternate screen buffer
    this.stdout.write('\x1b[?25h\x1b[?1049l')
  }

  appendLog(logKey: string, chunk: string): void {
    let bucket = this.logs.get(logKey)
    if (!bucket) {
      bucket = { lines: [], partial: '' }
      this.logs.set(logKey, bucket)
    }
    const next = formatLineBuffer(bucket.lines, bucket.partial, chunk)
    bucket.partial = next.partial

    const nextAll = formatLineBuffer(this.allLogs.lines, this.allLogs.partial, chunk)
    this.allLogs.partial = nextAll.partial

    if (this.running) {
      this.requestRender()
    }
  }

  createCoordinatorLogWriter(): (chunk: string) => void {
    return chunk => this.appendLog('__coordinator__', chunk)
  }

  createSubagentLogWriter(subagentId: string): (chunk: string) => void {
    return chunk => this.appendLog(subagentId, chunk)
  }

  requestRender(): void {
    if (!this.running || this.renderScheduled) return
    this.renderScheduled = true
    queueMicrotask(() => {
      this.renderScheduled = false
      if (this.running) this.renderNow()
    })
  }

  private setFlash(msg: string): void {
    this.state.flashMessage = msg
    if (this.flashTimer) clearTimeout(this.flashTimer)
    this.flashTimer = setTimeout(() => {
      this.state.flashMessage = undefined
      this.requestRender()
    }, 3500)
    this.requestRender()
  }

  private handleKey(seq: string): void {
    // Ctrl+C or q
    if (seq === '\x03' || seq === 'q' || seq === 'Q') {
      this.deps.onQuit()
      return
    }

    const snapshot = this.deps.getSnapshot()
    const items = buildDashboardItems(snapshot)
    const curIdx = Math.max(
      0,
      items.findIndex(i => i.id === this.state.selectedId),
    )

    // Up arrow / k
    if (seq === '\x1b[A' || seq === 'k') {
      const next = items[(curIdx - 1 + items.length) % items.length]
      if (next) {
        this.state.selectedId = next.id
        this.state.logScrollOffset = 0
        this.requestRender()
      }
      return
    }

    // Down arrow / j
    if (seq === '\x1b[B' || seq === 'j') {
      const next = items[(curIdx + 1) % items.length]
      if (next) {
        this.state.selectedId = next.id
        this.state.logScrollOffset = 0
        this.requestRender()
      }
      return
    }

    // Toggle all logs vs selected agent log
    if (seq === 'l' || seq === 'L' || seq === '\t') {
      this.state.showAllLogs = !this.state.showAllLogs
      this.state.logScrollOffset = 0
      this.requestRender()
      return
    }

    // Scroll log pane up / down
    if (seq === '[' || seq === '\x1b[5~') {
      this.state.logScrollOffset += 5
      this.requestRender()
      return
    }
    if (seq === ']' || seq === '\x1b[6~') {
      this.state.logScrollOffset = Math.max(0, this.state.logScrollOffset - 5)
      this.requestRender()
      return
    }

    // Cancel selected running/queued subagent
    if (seq === 'x' || seq === 'X' || seq === 'c') {
      const selected = items[curIdx]
      if (!selected || selected.kind !== 'subagent') {
        this.setFlash('Select a running or queued subagent first to cancel it')
        return
      }
      const res = this.deps.onCancelSubagent(selected.id)
      this.setFlash(res.message)
    }
  }

  private renderNow(): void {
    const snapshot = this.deps.getSnapshot()
    const items = buildDashboardItems(snapshot)
    if (!items.some(i => i.id === this.state.selectedId)) {
      this.state.selectedId = '__coordinator__'
    }

    const activeBucket = this.state.showAllLogs
      ? this.allLogs
      : (this.logs.get(this.state.selectedId) ?? { lines: [], partial: '' })
    const lines = activeBucket.partial
      ? [...activeBucket.lines, activeBucket.partial]
      : activeBucket.lines

    const cols = this.stdout.columns || 100
    const rows = this.stdout.rows || 30
    const frame = renderDashboardFrame({
      snapshot,
      state: this.state,
      logLines: lines,
      cols,
      rows,
    })
    this.stdout.write(frame)
  }
}
