import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { RuntimeConfig } from '../src/config.ts'
import {
  SubagentManager,
  formatCompletedUpdatesBlock,
  formatThreadStartAck,
} from '../src/subagent-manager.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'agy-subagent-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeRuntime(overrides?: Partial<RuntimeConfig>): RuntimeConfig {
  return {
    token: 'test-token',
    agyBin: 'agy',
    defaultCwd: process.cwd(),
    permissionMode: 'always-proceed',
    subagentsEnabled: true,
    maxSubagents: 2,
    subagentTimeoutMs: 0,
    subagentStallTimeoutMs: 5000,
    turnStallTimeoutMs: 5000,
    subagentThreads: 'auto',
    subagentLiveFeed: true,
    subagentLiveFeedIntervalMs: 2500,
    discordLiveStatus: true,
    dashboardMode: 'off',
    idleTimeoutMs: 60_000,
    prewarmSessions: false,
    prewarmChannels: [],
    prewarmMaxChannels: 3,
    streamReplies: true,
    streamEditIntervalMs: 700,
    staticMode: false,
    autoDownloadAttachments: false,
    streamLog: false,
    showThinking: false,
    prWatchEnabled: false,
    prWatchIntervalMs: 60_000,
    prWatchArchiveOnClose: false,
    ghBin: 'gh',
    ...overrides,
  }
}

/**
 * Spawns a tiny Bun worker script that reads one NDJSON user prompt from stdin,
 * sleeps `delayMs`, emits a fake agy stream-json init/step/result sequence, and exits.
 */
function createMockSpawner(
  behavior: (args: string[], cwd: string) => {
    delayMs?: number
    pulses?: number
    pulseIntervalMs?: number
    response?: string
    status?: string
    error?: string
    hang?: boolean
    exitCode?: number
  },
) {
  return (cmd: string[], cwd: string) => {
    const cfg = behavior(cmd, cwd)
    const script = `
      const reader = Bun.stdin.stream().getReader();
      await reader.read();
      const cfg = ${JSON.stringify(cfg)};
      if (cfg.hang) {
        await Bun.sleep(60000);
        process.exit(0);
      }
      if (cfg.delayMs) await Bun.sleep(cfg.delayMs);
      if (typeof cfg.exitCode === 'number') {
        process.stderr.write('simulated crash\\n');
        process.exit(cfg.exitCode);
      }
      console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-worker' }));
      if (cfg.pulses && cfg.pulseIntervalMs) {
        for (let i = 1; i <= cfg.pulses; i++) {
          await Bun.sleep(cfg.pulseIntervalMs);
          console.log(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: i, step_type: 'tool_call', state: 'DONE', tool_name: 'run_command' }
          }));
        }
      }
      if (cfg.response) {
        console.log(JSON.stringify({
          event: 'step_update',
          step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: cfg.response }
        }));
      }
      console.log(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-worker',
          status: cfg.status ?? 'SUCCESS',
          response: cfg.response ?? '',
          error: cfg.error,
          duration_seconds: (cfg.delayMs ?? 10) / 1000
        }
      }));
      process.exit(0);
    `
    return Bun.spawn([process.execPath, '-e', script], {
      cwd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  }
}

describe('SubagentManager', () => {
  test('runs tasks in parallel up to maxSubagents, queues overflow FIFO, and cleans up worker dirs', async () => {
    const delivered: Array<{ chatId: string; text: string; replyTo?: string }> = []
    const createdDirs: string[] = []
    let spawnCount = 0

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 2 }),
      createWorkerRuntimeDir(id) {
        const dir = makeTempDir(`worker-${id}-`)
        mkdirSync(join(dir, '.agents'), { recursive: true })
        createdDirs.push(dir)
        return dir
      },
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async (chatId, text, replyTo) => {
        delivered.push({ chatId, text, replyTo })
      },
      deliverError: async () => {},
      spawnProcess: createMockSpawner(() => {
        const n = ++spawnCount
        return { delayMs: 120, response: `result-${n}` }
      }),
    })

    const t0 = Date.now()
    const a = mgr.spawn({ chatId: 'c1', task: 'task A', role: 'Worker A', replyTo: 'm1' })
    const b = mgr.spawn({ chatId: 'c1', task: 'task B', role: 'Worker B', replyTo: 'm2' })
    const c = mgr.spawn({ chatId: 'c1', task: 'task C', role: 'Worker C', replyTo: 'm3' })

    expect(a.status).toBe('running')
    expect(b.status).toBe('running')
    expect(c.status).toBe('queued')
    expect(c.queuePosition).toBe(1)

    await mgr.waitForIdle()
    const elapsed = Date.now() - t0

    // 3 tasks @ 120ms each with concurrency 2 should take ~240ms (+ process startup), not 360ms+
    expect(delivered).toHaveLength(3)
    expect(delivered.map(d => d.text).sort()).toEqual(['result-1', 'result-2', 'result-3'])
    expect(delivered.map(d => d.replyTo).sort()).toEqual(['m1', 'm2', 'm3'])
    expect(elapsed).toBeLessThan(1500)

    // Ephemeral worker dirs cleaned up
    for (const dir of createdDirs) {
      expect(existsSync(dir)).toBe(false)
    }

    // Completed updates ledger captured all 3 and drains cleanly
    const updates = mgr.drainCompletedUpdates('c1')
    expect(updates).toHaveLength(3)
    expect(mgr.drainCompletedUpdates('c1')).toEqual([])
    const block = formatCompletedUpdatesBlock(updates)
    expect(block).toContain('<subagent_updates>')
    expect(block).toContain('Worker A')
    expect(block).toContain('</subagent_updates>')
  })

  test('tracks repliedViaTool per subagent independently without cross-suppressing fallback replies', async () => {
    const delivered: Array<{ chatId: string; text: string }> = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 2 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async (chatId, text) => {
        delivered.push({ chatId, text })
      },
      deliverError: async () => {},
      spawnProcess: createMockSpawner(() => ({ delayMs: 100, response: 'fallback text' })),
    })

    const a = mgr.spawn({ chatId: 'c1', task: 'task A', role: 'Direct Replier' })
    const b = mgr.spawn({ chatId: 'c1', task: 'task B', role: 'Fallback Replier' })

    // Only subagent A replied via MCP discord.reply
    mgr.markReplied(a.id)

    await mgr.waitForIdle()

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toEqual({ chatId: 'c1', text: 'fallback text' })
    const summary = mgr.getSummary('c1')
    const recA = summary.recent.find(r => r.id === a.id)
    const recB = summary.recent.find(r => r.id === b.id)
    expect(recA?.repliedViaTool).toBe(true)
    expect(recB?.repliedViaTool).toBe(false)
  })

  test('cancels running and queued subagents cleanly and promotes next queued worker', async () => {
    const delivered: string[] = []
    const errors: string[] = []
    let count = 0

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 1 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async (_chatId, text) => {
        delivered.push(text)
      },
      deliverError: async (_chatId, text) => {
        errors.push(text)
      },
      spawnProcess: createMockSpawner(() => {
        const n = ++count
        if (n === 1) return { hang: true }
        return { delayMs: 30, response: `ok-${n}` }
      }),
    })

    const first = mgr.spawn({ chatId: 'c1', task: 'hang forever', role: 'Stuck' })
    const second = mgr.spawn({ chatId: 'c1', task: 'drop me', role: 'Queued Drop' })
    const third = mgr.spawn({ chatId: 'c1', task: 'run me', role: 'Promoted' })

    expect(first.status).toBe('running')
    expect(second.status).toBe('queued')
    expect(third.status).toBe('queued')

    // Cancel queued #2 first, then cancel running #1 -> #3 should immediately run and succeed
    expect(mgr.cancel(second.id).cancelled).toBe(true)
    expect(mgr.cancel(first.id).cancelled).toBe(true)

    await mgr.waitForIdle()

    expect(errors).toEqual([])
    expect(delivered).toEqual(['ok-2'])
  })

  test('enforces optional hard wall-clock timeout when configured', async () => {
    const errors: string[] = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 1, subagentTimeoutMs: 120, subagentStallTimeoutMs: 0 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async (_chatId, text) => {
        errors.push(text)
      },
      spawnProcess: createMockSpawner(() => ({ hang: true })),
    })

    mgr.spawn({ chatId: 'c1', task: 'slow task', role: 'Slow Worker' })
    await mgr.waitForIdle()

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('timed out')
  })

  test('enforces stall timeout when worker produces no output', async () => {
    const errors: string[] = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 1, subagentTimeoutMs: 0, subagentStallTimeoutMs: 120 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async (_chatId, text) => {
        errors.push(text)
      },
      spawnProcess: createMockSpawner(() => ({ hang: true })),
    })

    mgr.spawn({ chatId: 'c1', task: 'wedged task', role: 'Wedged Worker' })
    await mgr.waitForIdle()

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('stalled (no activity for 120ms)')
  })

  test('resets stall timeout on stdout activity so long active workers complete', async () => {
    const delivered: string[] = []
    const errors: string[] = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 1, subagentTimeoutMs: 0, subagentStallTimeoutMs: 160 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async (_chatId, text) => {
        delivered.push(text)
      },
      deliverError: async (_chatId, text) => {
        errors.push(text)
      },
      // 4 pulses * 70ms = 280ms total (> 160ms stall timeout), but each gap < 160ms
      spawnProcess: createMockSpawner(() => ({
        pulses: 4,
        pulseIntervalMs: 70,
        response: 'finished long active task',
      })),
    })

    mgr.spawn({ chatId: 'c1', task: 'long active task', role: 'Active Worker' })
    await mgr.waitForIdle()

    expect(errors).toEqual([])
    expect(delivered).toEqual(['finished long active task'])
  })

  test('routes threaded subagents to threadId, tracks live tool activity, and fires onWorkerCompleted', async () => {
    const delivered: Array<{ chatId: string; text: string; replyTo?: string }> = []
    const completedRecords: Array<{ id: string; threadId?: string; conversationId?: string; toolCount: number }> = []
    let stateChanges = 0

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 2 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({
        cwd: process.cwd(),
        permissionMode: 'always-proceed',
        channelLabel: '#general-dev',
      }),
      deliverText: async (chatId, text, replyTo) => {
        delivered.push({ chatId, text, replyTo })
      },
      deliverError: async () => {},
      onStateChange: () => {
        stateChanges++
      },
      onWorkerCompleted: rec => {
        completedRecords.push({
          id: rec.id,
          threadId: rec.threadId,
          conversationId: rec.conversationId,
          toolCount: rec.toolCount,
        })
      },
      spawnProcess: (_cmd, cwd) => {
        const script = `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-thread-1' }));
          console.log(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'bun test' } } }
          }));
          console.log(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'run_command' }
          }));
          console.log(JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-thread-1', status: 'SUCCESS', response: 'posted in thread', duration_seconds: 0.2 }
          }));
          process.exit(0);
        `
        return Bun.spawn([process.execPath, '-e', script], {
          cwd,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        })
      },
    })

    const res = mgr.spawn({
      chatId: 'parent-chan',
      task: 'investigate bug',
      role: 'Bug Fixer',
      replyTo: 'msg-1',
      threadId: 'thread-999',
    })
    expect(res.threadId).toBe('thread-999')

    await mgr.waitForIdle()

    // Delivery goes directly to the thread (without redundant replyTo),
    // preceded by the automatic thread-start acknowledgment
    expect(delivered).toEqual([
      {
        chatId: 'thread-999',
        text: formatThreadStartAck({ id: res.id, role: 'Bug Fixer' }),
        replyTo: undefined,
      },
      { chatId: 'thread-999', text: 'posted in thread', replyTo: undefined },
    ])
    // Parent channel coordinator still receives <subagent_updates>
    const updates = mgr.drainCompletedUpdates('parent-chan')
    expect(updates).toHaveLength(1)
    expect(updates[0]!.role).toBe('Bug Fixer')

    expect(completedRecords).toEqual([
      { id: res.id, threadId: 'thread-999', conversationId: 'conv-thread-1', toolCount: 1 },
    ])
    expect(stateChanges).toBeGreaterThanOrEqual(3)
  })

  test('posts thread-start ack via deliverNotice only for dedicated threads without setting repliedViaTool', async () => {
    const notices: Array<{ chatId: string; text: string }> = []
    const delivered: Array<{ chatId: string; text: string; replyTo?: string }> = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 2 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async (chatId, text, replyTo) => {
        delivered.push({ chatId, text, replyTo })
      },
      deliverError: async () => {},
      deliverNotice: async (chatId, text) => {
        notices.push({ chatId, text })
      },
      spawnProcess: createMockSpawner(() => ({ delayMs: 40, response: 'final worker answer' })),
    })

    const threaded = mgr.spawn({
      chatId: 'guild-chan',
      task: 'threaded task',
      role: 'Thread Worker',
      replyTo: 'msg-1',
      threadId: 'thread-123',
    })
    const direct = mgr.spawn({
      chatId: 'dm-chan',
      task: 'direct task',
      role: 'DM Worker',
      replyTo: 'msg-2',
    })

    // Start ack is dispatched immediately for the dedicated thread, never for non-threaded chats
    expect(notices).toEqual([
      {
        chatId: 'thread-123',
        text: `🚀 **Thread Worker** (\`${threaded.id}\`) started working on this task…`,
      },
    ])

    await mgr.waitForIdle()

    // Both workers still deliver their final answers normally (repliedViaTool stayed false)
    const threadedRec = mgr.getSummary('guild-chan').recent.find(r => r.id === threaded.id)
    const directRec = mgr.getSummary('dm-chan').recent.find(r => r.id === direct.id)
    expect(threadedRec?.repliedViaTool).toBe(false)
    expect(directRec?.repliedViaTool).toBe(false)
    expect(delivered).toContainEqual({
      chatId: 'thread-123',
      text: 'final worker answer',
      replyTo: undefined,
    })
    expect(delivered).toContainEqual({
      chatId: 'dm-chan',
      text: 'final worker answer',
      replyTo: 'msg-2',
    })
  })

  test('delays thread-start ack until a queued worker starts and skips it if cancelled while queued', async () => {
    const notices: Array<{ chatId: string; text: string }> = []
    let count = 0

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 1 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async () => {},
      deliverNotice: async (chatId, text) => {
        notices.push({ chatId, text })
      },
      spawnProcess: createMockSpawner(() => {
        const n = ++count
        return { delayMs: n === 1 ? 80 : 30, response: `done-${n}` }
      }),
    })

    const first = mgr.spawn({
      chatId: 'guild-chan',
      task: 'first task',
      role: 'First',
      threadId: 'thread-1',
    })
    const cancelled = mgr.spawn({
      chatId: 'guild-chan',
      task: 'cancelled task',
      role: 'Cancelled',
      threadId: 'thread-2',
    })
    const promoted = mgr.spawn({
      chatId: 'guild-chan',
      task: 'promoted task',
      role: 'Promoted',
      threadId: 'thread-3',
    })

    // Only the running worker should have acked so far
    expect(notices).toEqual([
      { chatId: 'thread-1', text: formatThreadStartAck({ id: first.id, role: 'First' }) },
    ])

    expect(mgr.cancel(cancelled.id).cancelled).toBe(true)

    await mgr.waitForIdle()

    // Promoted worker acks when it starts; cancelled-while-queued worker never acks
    expect(notices).toEqual([
      { chatId: 'thread-1', text: formatThreadStartAck({ id: first.id, role: 'First' }) },
      { chatId: 'thread-3', text: formatThreadStartAck({ id: promoted.id, role: 'Promoted' }) },
    ])
  })

  test('continues running and delivers final answer even if thread-start ack fails', async () => {
    const delivered: Array<{ chatId: string; text: string }> = []
    const origError = console.error
    console.error = () => {}

    try {
      const mgr = new SubagentManager({
        runtime: makeRuntime({ maxSubagents: 1 }),
        createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
        getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
        deliverText: async (chatId, text) => {
          delivered.push({ chatId, text })
        },
        deliverError: async () => {},
        deliverNotice: async () => {
          throw new Error('simulated discord 503')
        },
        spawnProcess: createMockSpawner(() => ({ delayMs: 30, response: 'still succeeded' })),
      })

      mgr.spawn({
        chatId: 'guild-chan',
        task: 'resilient task',
        role: 'Resilient Worker',
        threadId: 'thread-err',
      })

      await mgr.waitForIdle()
      expect(delivered).toEqual([{ chatId: 'thread-err', text: 'still succeeded' }])
    } finally {
      console.error = origError
    }
  })

  test('matches, cancels, and awaits dedicated-thread workers by threadId without blocking non-threaded thread workers', async () => {
    const events: string[] = []
    let spawnCount = 0

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 4 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async () => {},
      onWorkerCompleted: record => {
        events.push(`completed:${record.id}:${record.status}`)
      },
      spawnProcess: createMockSpawner(() => {
        const n = ++spawnCount
        return { delayMs: n === 1 ? 120 : 120, response: `ok-${n}` }
      }),
    })

    // 1. Dedicated-thread worker spawned from parent-chan into thread-A
    const dedicated = mgr.spawn({
      chatId: 'parent-chan',
      task: 'initial dedicated task',
      role: 'Thread Owner',
      threadId: 'thread-A',
    })

    // 2. Non-threaded background worker spawned FROM thread-B's own session
    const childFromThread = mgr.spawn({
      chatId: 'thread-B',
      task: 'background helper in thread-B',
      role: 'Helper',
    })

    // getSummary(threadId) finds dedicated-thread workers by threadId
    expect(mgr.getSummary('thread-A').running.map(r => r.id)).toEqual([dedicated.id])
    expect(mgr.list('thread-A')).toContain(dedicated.id)

    // getActiveForThread only tracks dedicated-thread workers (not workers spawned from thread-B)
    expect(mgr.getActiveForThread('thread-A').running.map(r => r.id)).toEqual([dedicated.id])
    expect(mgr.getActiveForThread('thread-B').running).toEqual([])
    expect(mgr.getSummary('thread-B').running.map(r => r.id)).toEqual([childFromThread.id])

    // waitForThreadWorkers resolves AFTER onWorkerCompleted runs
    const waiter = mgr.waitForThreadWorkers('thread-A').then(outcome => {
      events.push(`waiter:${outcome}`)
      return outcome
    })

    expect(await waiter).toBe('completed')
    const compIdx = events.indexOf(`completed:${dedicated.id}:completed`)
    const waitIdx = events.indexOf('waiter:completed')
    expect(compIdx).toBeGreaterThanOrEqual(0)
    expect(waitIdx).toBeGreaterThan(compIdx)

    await mgr.waitForIdle()

    // Now test cancelling a dedicated-thread worker via cancelForChat(threadId)
    const toCancel = mgr.spawn({
      chatId: 'parent-chan',
      task: 'long task to cancel',
      role: 'Cancellable',
      threadId: 'thread-C',
    })
    const cancelWaiter = mgr.waitForThreadWorkers('thread-C')
    expect(mgr.cancelForChat('thread-C')).toBe(1)
    expect(await cancelWaiter).toBe('cancelled')
    expect(mgr.getSummary('thread-C').running).toEqual([])
    expect(mgr.getSummary('thread-C').recent[0]?.id).toBe(toCancel.id)
    expect(mgr.getSummary('thread-C').recent[0]?.status).toBe('cancelled')
  })
})
