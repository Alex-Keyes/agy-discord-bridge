import { describe, expect, test } from 'bun:test'
import {
  DiscordSubagentStatusBoard,
  formatBusySessionNotice,
  formatBusyThreadWorkerNotice,
  formatDiscordStatusBoard,
  formatDurationShort,
} from '../src/discord-status.ts'
import type { SubagentManager, SubagentRecord } from '../src/subagent-manager.ts'
import {
  buildDashboardItems,
  renderDashboardFrame,
  type DashboardSnapshot,
} from '../src/terminal-dashboard.ts'

function makeRecord(overrides: Partial<SubagentRecord>): SubagentRecord {
  return {
    id: 'sa-111111',
    chatId: 'chan-1',
    deliveryChatId: 'chan-1',
    role: 'Worker',
    task: 'do work',
    cwd: '/tmp',
    permissionMode: 'always-proceed',
    status: 'running',
    createdAt: 1000,
    startedAt: 1000,
    repliedViaTool: false,
    toolCount: 0,
    ...overrides,
  }
}

describe('DiscordSubagentStatusBoard', () => {
  test('formats running, queued, and finished workers with threads and live activity', () => {
    const running = [
      makeRecord({
        id: 'sa-aaa111',
        role: 'Bug Fixer',
        startedAt: 10_000,
        threadId: 'thr-1',
        toolCount: 3,
        currentActivity: '⚙ run_command(bun test)',
      }),
    ]
    const queued = [
      makeRecord({
        id: 'sa-bbb222',
        role: 'Test Runner',
        status: 'queued',
        threadId: 'thr-2',
      }),
    ]
    const finished = [
      makeRecord({
        id: 'sa-ccc333',
        role: 'PR Reviewer',
        status: 'completed',
        durationSeconds: 75,
        summary: 'Reviewed PR #583 and posted feedback',
      }),
    ]

    const text = formatDiscordStatusBoard({
      running,
      queued,
      finished,
      maxConcurrent: 4,
      nowMs: 52_000,
    })

    expect(text).toContain('🧵 **Subagents** (`1/4` running · `1` queued)')
    expect(text).toContain('`sa-aaa111` **Bug Fixer** (`42s`, 3 tools) → <#thr-1> — `⚙ run_command(bun test)`')
    expect(text).toContain('`#1` `sa-bbb222` **Test Runner** → <#thr-2> — queued')
    expect(text).toContain('✅ `sa-ccc333` **PR Reviewer** (`1m 15s`) — Reviewed PR #583')
    expect(formatDurationShort(3665)).toBe('1h 1m')
  })

  test('formats busy session and thread-worker notices with live activity and stop hint', () => {
    const sessionNotice = formatBusySessionNotice(
      {
        activeTurnStartedAt: 10_000,
        lastActivityAt: 100_000,
        currentActivity: '⚙ run_command(python train.py)',
        queued: 2,
      },
      2,
      190_000,
    )
    expect(sessionNotice).toContain('3m')
    expect(sessionNotice).toContain('last activity `1m 30s` ago')
    expect(sessionNotice).toContain('⚙ run_command(python train.py)')
    expect(sessionNotice).toContain('#2 in queue')
    expect(sessionNotice).toContain('!agy stop')

    const runningWorkerNotice = formatBusyThreadWorkerNotice(
      makeRecord({
        id: 'sa-rl0001',
        role: 'RL Explorer',
        status: 'running',
        startedAt: 10_000,
        lastActivityAt: 50_000,
        toolCount: 7,
        currentActivity: '⚙ read_file(runs/train.log)',
      }),
      70_000,
    )
    expect(runningWorkerNotice).toContain('**RL Explorer** (`sa-rl0001`)')
    expect(runningWorkerNotice).toContain('`1m`, 7 tools, last activity `20s` ago')
    expect(runningWorkerNotice).toContain('!agy stop')

    const queuedWorkerNotice = formatBusyThreadWorkerNotice(
      makeRecord({
        id: 'sa-rl0002',
        role: 'RL Explorer',
        status: 'queued',
      }),
      70_000,
    )
    expect(queuedWorkerNotice).toContain('queued to start in this thread')
    expect(queuedWorkerNotice).toContain('!agy stop')
  })

  test('posts once, edits in-place during wave, and finalizes when all workers complete', async () => {
    const state = {
      running: [
        makeRecord({
          id: 'sa-1',
          role: 'Codebase Scout',
          startedAt: 1000,
          currentActivity: '⚙ read_file(src/bridge.ts)',
        }),
      ],
      queued: [] as SubagentRecord[],
      recent: [] as SubagentRecord[],
      maxConcurrent: 4,
    }

    const fakeMgr = {
      getSummary: () => state,
    } as unknown as SubagentManager

    const sent: string[] = []
    const edits: Array<{ id: string; content: string }> = []
    let clock = 5000

    const board = new DiscordSubagentStatusBoard({
      enabled: true,
      subagents: fakeMgr,
      minEditIntervalMs: 50,
      refreshIntervalMs: 0,
      now: () => clock,
      sendStatusMessage: async (_chatId, content) => {
        sent.push(content)
        return `msg-${sent.length}`
      },
      editStatusMessage: async (_chatId, messageId, content) => {
        edits.push({ id: messageId, content })
        return true
      },
    })

    // First spawn posts status card
    board.notifyChange('chan-1')
    await Bun.sleep(20)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('sa-1')

    // Activity update edits same message after throttle interval
    clock += 100
    state.running[0]!.currentActivity = '⚙ run_command(bun test)'
    board.notifyChange('chan-1')
    await Bun.sleep(20)
    expect(edits).toHaveLength(1)
    expect(edits[0]!.id).toBe('msg-1')
    expect(edits[0]!.content).toContain('run_command(bun test)')

    // Wave completes -> final edit and board detaches
    clock += 100
    const done = {
      ...state.running[0]!,
      status: 'completed' as const,
      durationSeconds: 4.2,
      summary: 'All tests pass',
    }
    state.running = []
    state.recent = [done]
    board.notifyChange('chan-1')
    await Bun.sleep(20)

    expect(edits).toHaveLength(2)
    expect(edits[1]!.content).toContain('✅ **Subagents complete**')
    expect(edits[1]!.content).toContain('All tests pass')

    // Next wave starts a brand-new message at the bottom of the channel
    clock += 100
    state.running = [makeRecord({ id: 'sa-2', role: 'Next Wave', startedAt: clock })]
    board.notifyChange('chan-1')
    await Bun.sleep(20)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('sa-2')

    board.dispose()
  })
})

describe('TerminalDashboard rendering', () => {
  test('renders coordinator, selectable running/queued/recent subagents, and active log pane', () => {
    const snapshot: DashboardSnapshot = {
      meta: {
        botTag: 'Gemma#1234',
        cwd: '/home/alex/Projects/airborne',
        permissionMode: 'always-proceed',
        mcpUrl: 'http://127.0.0.1:41234/mcp',
        channelCount: 3,
        subagentsEnabled: true,
        coordinatorEffort: 'low',
        subagentEffort: 'high',
        authExpired: false,
      },
      coordinators: [
        {
          chatId: 'chan-1',
          channelLabel: '#general-dev',
          cwd: '/home/alex/Projects/airborne',
          permissionMode: 'always-proceed',
          conversationId: '90245058-4478',
          running: true,
          busy: true,
          queued: 0,
          currentActivity: '⚙ discord.spawn_subagent',
          activeTurnStartedAt: 9_000,
        },
      ],
      running: [
        makeRecord({
          id: 'sa-a1b2c3',
          role: 'Capture Bomb Fixer',
          channelLabel: '#general-dev',
          threadId: 'thr-1',
          startedAt: 5_000,
          toolCount: 4,
          currentActivity: '⚙ run_command(npm test)',
        }),
      ],
      queued: [
        makeRecord({
          id: 'sa-d4e5f6',
          role: 'Art QA Pass',
          channelLabel: '#general-dev',
          status: 'queued',
        }),
      ],
      recent: [
        makeRecord({
          id: 'sa-998877',
          role: 'EAS Build',
          channelLabel: '#general-dev',
          status: 'completed',
          durationSeconds: 218,
          summary: 'Build 51 uploaded to TestFlight',
        }),
      ],
      maxConcurrent: 4,
    }

    const items = buildDashboardItems(snapshot)
    expect(items.map(i => i.id)).toEqual([
      '__coordinator__',
      'sa-a1b2c3',
      'sa-d4e5f6',
      'sa-998877',
    ])

    const frame = renderDashboardFrame({
      snapshot,
      state: {
        selectedId: 'sa-a1b2c3',
        showAllLogs: false,
        spinnerFrame: 2,
        logScrollOffset: 0,
      },
      logLines: ['⚙ run_command(npm test)', '✓ 42 tests passed'],
      cols: 110,
      rows: 26,
      nowMs: 47_000,
    })

    const plain = frame.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    expect(plain).toContain('agy-discord-bridge Gemma#1234')
    expect(plain).toContain('Subagents 1/4 (+1 queued)')
    expect(plain).toContain('COORDINATOR')
    expect(plain).toContain('#general-dev')
    expect(plain).toContain('SUBAGENTS')
    expect(plain).toContain('▸ ⠹ sa-a1b2c3 Capture Bomb Fixer')
    expect(plain).toContain('sa-d4e5f6 Art QA Pass')
    expect(plain).toContain('sa-998877 EAS Build')
    expect(plain).toContain('LIVE STREAM · sa-a1b2c3 · Capture Bomb Fixer')
    expect(plain).toContain('✓ 42 tests passed')
  })
})
