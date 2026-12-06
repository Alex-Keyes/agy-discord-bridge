import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import type { RuntimeConfig } from '../src/config.ts'
import {
  SubagentLiveFeed,
  formatSubagentLiveFeed,
  formatThinkingSnippet,
  formatToolTrailTarget,
  getToolIcon,
  resolveToolDisplayName,
} from '../src/subagent-live-feed.ts'
import { SubagentManager, formatThreadStartAck } from '../src/subagent-manager.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'agy-live-feed-test-'): string {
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
    subagentLiveFeedIntervalMs: 50,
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

describe('subagent live feed formatters', () => {
  test('maps tools to clean icons and resolves MCP tool names', () => {
    expect(getToolIcon('read_file')).toBe('📖')
    expect(getToolIcon('edit_file')).toBe('✏️')
    expect(getToolIcon('write_file')).toBe('✏️')
    expect(getToolIcon('run_command')).toBe('⚡')
    expect(getToolIcon('grep_search')).toBe('🔍')
    expect(getToolIcon('invoke_subagent')).toBe('🤖')
    expect(getToolIcon('discord.reply')).toBe('💬')
    expect(getToolIcon('monarch.get_accounts')).toBe('🔌')
    expect(getToolIcon('update_steps')).toBe('📋')
    expect(getToolIcon('browser_click')).toBe('🌐')
    expect(getToolIcon('custom_unknown')).toBe('🔧')

    expect(
      resolveToolDisplayName('call_mcp_tool', { ServerName: 'discord', ToolName: 'react' }),
    ).toBe('discord.react')
    expect(resolveToolDisplayName('read_file', { Path: 'src/config.ts' })).toBe('read_file')
  })

  test('formats compact relative file targets, commands, and MCP arguments', () => {
    const cwd = '/home/alex/Projects/agy-discord-bridge'
    expect(
      formatToolTrailTarget('read_file', { Path: `${cwd}/src/config.ts` }, cwd),
    ).toBe('src/config.ts')
    expect(
      formatToolTrailTarget('read_file', { Path: cwd }, cwd),
    ).toBe('.')
    expect(
      formatToolTrailTarget('read_file', { Path: `${homedir()}/notes/todo.md` }, '/other/dir'),
    ).toBe('~/notes/todo.md')
    expect(
      formatToolTrailTarget('run_command', { CommandLine: 'bun test && bun run typecheck' }, cwd),
    ).toBe('bun test && bun run typecheck')
    expect(
      formatToolTrailTarget(
        'call_mcp_tool',
        { ServerName: 'discord', ToolName: 'react', Arguments: { emoji: '🎉', chat_id: '123' } },
        cwd,
      ),
    ).toBe('🎉')
    // Backticks & newlines are sanitized
    expect(
      formatToolTrailTarget('run_command', { CommandLine: 'echo `hi`\nnext' }, cwd),
    ).toBe("echo 'hi' next")
  })

  test('trims thinking snippets cleanly to latest tail window on word boundaries', () => {
    expect(formatThinkingSnippet('   \n  ')).toBe('')
    expect(formatThinkingSnippet('Short thought.\nSecond line.')).toBe('Short thought. Second line.')
    expect(formatThinkingSnippet('> ```ts\nconst x = 1\n```')).toBe("'''ts const x = 1 '''")

    const longThought =
      'First I inspected the directory structure and read package.json. ' +
      'Then I checked src/config.ts to verify env var conventions. ' +
      'Now I am designing the throttled live progress card for Discord threads.'
    const trimmed = formatThinkingSnippet(longThought, 90)
    expect(trimmed.startsWith('…')).toBe(true)
    expect(trimmed.length).toBeLessThanOrEqual(90)
    expect(trimmed).toContain('throttled live progress card for Discord threads.')
    // Word-boundary aligned (does not start with a clipped fragment like "…ed live")
    expect(trimmed).not.toMatch(/^…[a-z]{1,2}\s/)
  })

  test('renders running, writing, completed, failed, and cancelled progress cards', () => {
    const runningCard = formatSubagentLiveFeed(
      {
        id: 'sa-f74215',
        role: 'Live Feed Builder',
        status: 'running',
        phase: 'tools',
        startedAt: 10_000,
        toolCount: 6,
        thinkingSnippet: 'Editing src/subagent-manager.ts to wire live progress updates.',
        toolTrail: [
          {
            name: 'read_file',
            displayName: 'read_file',
            icon: '📖',
            target: 'src/config.ts',
            state: 'done',
            durationSeconds: 0.2,
          },
          {
            name: 'edit_file',
            displayName: 'edit_file',
            icon: '✏️',
            target: 'src/subagent-manager.ts',
            state: 'done',
            durationSeconds: 1.4,
          },
          {
            name: 'run_command',
            displayName: 'run_command',
            icon: '⚡',
            target: 'bun test',
            state: 'running',
          },
        ],
      },
      52_000,
    )

    expect(runningCard).toContain('⏳ **Live Feed Builder** (`sa-f74215`) · `42s` · 6 tools')
    expect(runningCard).toContain('> 💭 Editing src/subagent-manager.ts to wire live progress updates.')
    expect(runningCard).toContain('• 📖 `read_file` src/config.ts')
    expect(runningCard).not.toContain('(0.2s)') // sub-second tools stay uncluttered
    expect(runningCard).toContain('• ✏️ `edit_file` src/subagent-manager.ts (1.4s)')
    expect(runningCard).toContain('• ⚡ `run_command` bun test ⏳')

    const writingCard = formatSubagentLiveFeed(
      {
        id: 'sa-f74215',
        role: 'Live Feed Builder',
        status: 'running',
        phase: 'writing',
        startedAt: 10_000,
        toolCount: 1,
        thinkingSnippet: 'old thought',
        toolTrail: [],
      },
      25_000,
    )
    expect(writingCard).toContain('1 tool')
    expect(writingCard).toContain('> ✍️ Writing response…')

    const doneCard = formatSubagentLiveFeed({
      id: 'sa-f74215',
      role: 'Live Feed Builder',
      status: 'completed',
      phase: 'writing',
      startedAt: 10_000,
      durationSeconds: 83,
      toolCount: 12,
      thinkingSnippet: 'ephemeral thought',
      toolTrail: [
        { name: 'run_command', displayName: 'run_command', icon: '⚡', target: 'bun test', state: 'done' },
      ],
    })
    expect(doneCard).toContain('✅ Done in 1m 23s (12 tools) — **Live Feed Builder** (`sa-f74215`)')
    expect(doneCard).not.toContain('ephemeral thought')
    expect(doneCard).toContain('• ⚡ `run_command` bun test')

    const failedCard = formatSubagentLiveFeed({
      id: 'sa-err111',
      role: 'Deployer',
      status: 'failed',
      phase: 'tools',
      startedAt: 0,
      durationSeconds: 45,
      toolCount: 3,
      error: 'timed out after 10m',
      toolTrail: [
        { name: 'run_command', displayName: 'run_command', icon: '⚡', target: 'deploy.sh', state: 'error' },
      ],
    })
    expect(failedCard).toContain('❌ Failed: timed out after 10m — **Deployer** (`sa-err111`) (45s, 3 tools)')
    expect(failedCard).toContain('• ❌ `run_command` deploy.sh')

    const cancelledCard = formatSubagentLiveFeed({
      id: 'sa-can222',
      role: 'Explorer',
      status: 'cancelled',
      phase: 'tools',
      startedAt: 0,
      durationSeconds: 18,
      toolCount: 2,
      toolTrail: [],
    })
    expect(cancelledCard).toBe('🛑 Cancelled — **Explorer** (`sa-can222`) (18s, 2 tools)')
  })
})

describe('SubagentLiveFeed event parsing and throttling', () => {
  test('throttles rapid events, skips no-op edits, maintains 5-tool rolling window, and finalizes once', async () => {
    const sent: Array<{ chatId: string; content: string }> = []
    const edits: Array<{ chatId: string; messageId: string; content: string }> = []
    let clock = 10_000

    const feed = new SubagentLiveFeed({
      subagentId: 'sa-abc123',
      role: 'Test Builder',
      threadId: 'thr-1',
      cwd: '/repo',
      startedAt: clock,
      minEditIntervalMs: 80,
      refreshIntervalMs: 0,
      maxToolTrail: 4,
      now: () => clock,
      sendMessage: async (chatId, content) => {
        sent.push({ chatId, content })
        return 'msg-live-1'
      },
      editMessage: async (chatId, messageId, content) => {
        edits.push({ chatId, messageId, content })
        return true
      },
    })

    // 1. Initial start posts exactly one message immediately
    await feed.start()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.chatId).toBe('thr-1')
    expect(sent[0]!.content).toContain('⏳ **Test Builder** (`sa-abc123`) · `0s` · 0 tools')
    expect(sent[0]!.content).toContain('> 💭 Starting up…')

    // 2. Burst of rapid thinking deltas + 6 tool calls within throttle window
    clock += 10
    feed.onStepUpdate({ step_index: 1, step_type: 'agent_response', thinking_delta: 'Analyzing ' })
    feed.onStepUpdate({ step_index: 1, step_type: 'agent_response', thinking_delta: 'the codebase.' })
    for (let i = 1; i <= 6; i++) {
      feed.onStepUpdate({
        step_index: i + 1,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { Path: `/repo/src/file${i}.ts` } },
      })
      if (i < 6) {
        feed.onStepUpdate({
          step_index: i + 1,
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'read_file',
        })
      }
    }

    // Should not have spammed edits yet (still inside 80ms throttle window)
    expect(edits).toHaveLength(0)

    // Advance clock and wait for coalesced throttled flush
    clock += 90
    await Bun.sleep(110)

    expect(edits).toHaveLength(1)
    const mid = edits[0]!.content
    expect(edits[0]!.messageId).toBe('msg-live-1')
    expect(mid).toContain('6 tools')
    expect(mid).toContain('> 💭 Analyzing the codebase.')
    // Rolling window of 4 keeps files 3..6, dropping files 1..2
    expect(mid).not.toContain('src/file1.ts')
    expect(mid).not.toContain('src/file2.ts')
    expect(mid).toContain('• 📖 `read_file` src/file3.ts')
    expect(mid).toContain('• 📖 `read_file` src/file6.ts ⏳')

    // 3. Duplicate step_update producing identical content triggers zero edits
    clock += 100
    feed.onStepUpdate({
      step_index: 7,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: '/repo/src/file6.ts' } },
    })
    await Bun.sleep(30)
    expect(edits).toHaveLength(1) // deduplicated ACTIVE and unchanged content!
    expect(feed.getSnapshot().toolCount).toBe(6)

    // 4. Finalize settles still-running file6.ts and edits once to Done
    clock += 5000
    await feed.finalize('completed', { durationSeconds: 5.2 })
    expect(edits).toHaveLength(2)
    expect(edits[1]!.content).toContain('✅ Done in 5s (6 tools) — **Test Builder** (`sa-abc123`)')
    expect(edits[1]!.content).toContain('• 📖 `read_file` src/file6.ts')
    expect(edits[1]!.content).not.toContain('⏳')

    // Further updates after finalize are ignored
    feed.onStepUpdate({ step_index: 99, step_type: 'agent_response', thinking_delta: 'late' })
    await Bun.sleep(100)
    expect(edits).toHaveLength(2)
  })

  test('tails transcript.jsonl thinking blocks when stream-json does not emit thinking_delta', async () => {
    const brainDir = makeTempDir('agy-brain-')
    const convId = 'conv-think-1'
    const logDir = join(brainDir, convId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const transcriptPath = join(logDir, 'transcript.jsonl')

    const edits: string[] = []
    let clock = 1000

    const feed = new SubagentLiveFeed({
      subagentId: 'sa-thk111',
      role: 'Deep Thinker',
      threadId: 'thr-think',
      startedAt: clock,
      minEditIntervalMs: 0,
      refreshIntervalMs: 0,
      brainDir,
      now: () => clock,
      sendMessage: async () => 'msg-thk-1',
      editMessage: async (_chatId, _id, content) => {
        edits.push(content)
        return true
      },
    })

    await feed.start()
    feed.attachConversation(convId)
    feed.onStepUpdate({ conversation_id: convId, step_index: 0, step_type: 'user_input', state: 'DONE' })

    writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        thinking: 'Checking the webhook parser to verify merge commit matching.',
      }) + '\n',
    )

    clock += 2000
    feed.onStepUpdate({
      conversation_id: convId,
      step_index: 2,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: 'src/pr-watcher.ts' } },
    })

    await Bun.sleep(20)
    expect(edits.length).toBeGreaterThanOrEqual(1)
    const latest = edits[edits.length - 1]!
    expect(latest).toContain('> 💭 Checking the webhook parser to verify merge commit matching.')
    expect(latest).toContain('• 📖 `read_file` src/pr-watcher.ts ⏳')
    feed.dispose()
  })

  test('waits for in-flight initial send before performing final edit on ultra-fast completion', async () => {
    const ops: string[] = []
    let resolveSend!: (id: string) => void

    const feed = new SubagentLiveFeed({
      subagentId: 'sa-fast11',
      role: 'Fast Worker',
      threadId: 'thr-fast',
      minEditIntervalMs: 2500,
      refreshIntervalMs: 0,
      sendMessage: async (_chatId, content) => {
        ops.push(`send:${content.split('\n')[0]}`)
        return await new Promise<string>(resolve => {
          resolveSend = resolve
        })
      },
      editMessage: async (_chatId, messageId, content) => {
        ops.push(`edit:${messageId}:${content.split('\n')[0]}`)
        return true
      },
    })

    const startPromise = feed.start()
    const finalizePromise = feed.finalize('completed', { durationSeconds: 1.2, toolCount: 2 })

    // Resolve the slow initial send after finalize was already called
    resolveSend('msg-fast-1')
    await Promise.all([startPromise, finalizePromise])

    expect(ops).toHaveLength(2)
    expect(ops[0]).toContain('send:⏳ **Fast Worker**')
    expect(ops[1]).toContain('edit:msg-fast-1:✅ Done in 1s (2 tools)')
  })

  test('handles initial send failure gracefully without throwing or attempting edits', async () => {
    const errors: unknown[] = []
    let editCalls = 0

    const feed = new SubagentLiveFeed({
      subagentId: 'sa-err503',
      role: 'Resilient',
      threadId: 'thr-err',
      minEditIntervalMs: 0,
      refreshIntervalMs: 0,
      sendMessage: async () => {
        throw new Error('Discord 503')
      },
      editMessage: async () => {
        editCalls++
        return true
      },
      onError: err => errors.push(err),
    })

    await feed.start()
    feed.onStepUpdate({ step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file' })
    await feed.finalize('completed', { durationSeconds: 1 })

    expect(errors).toHaveLength(1)
    expect(editCalls).toBe(0)
  })
})

describe('SubagentManager live thread feed integration', () => {
  test('posts a single live-edited progress message in dedicated threads and finalizes before final reply', async () => {
    const timeline: string[] = []
    const edits: string[] = []
    const notices: string[] = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ subagentLiveFeed: true, subagentLiveFeedIntervalMs: 20 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async (chatId, text) => {
        timeline.push(`deliver:${chatId}:${text}`)
      },
      deliverError: async () => {},
      deliverNotice: async (_chatId, text) => {
        notices.push(text)
      },
      sendProgressMessage: async (chatId, content) => {
        timeline.push(`progress-send:${chatId}`)
        edits.push(content)
        return 'progress-msg-1'
      },
      editProgressMessage: async (chatId, messageId, content) => {
        timeline.push(`progress-edit:${chatId}:${messageId}`)
        edits.push(content)
        return true
      },
      spawnProcess: (_cmd, cwd) => {
        const script = `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-live-feed' }));
          await Bun.sleep(30);
          console.log(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', thinking_delta: 'Inspecting config before running tests.' }
          }));
          console.log(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'bun test' } } }
          }));
          await Bun.sleep(40);
          console.log(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'run_command', duration_seconds: 1.5 }
          }));
          console.log(JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-live-feed', status: 'SUCCESS', response: 'All checks green!', duration_seconds: 3.1 }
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

    mgr.spawn({
      chatId: 'parent-chan',
      task: 'run test suite',
      role: 'QA Runner',
      threadId: 'thread-live-1',
    })

    await mgr.waitForIdle()

    // No duplicate static start ack when live feed is active
    expect(notices).toEqual([])
    // Single progress message was posted once, edited live, finalized to Done BEFORE final reply
    expect(timeline[0]).toBe('progress-send:thread-live-1')
    expect(timeline[timeline.length - 1]).toBe('deliver:thread-live-1:All checks green!')
    expect(timeline[timeline.length - 2]).toBe('progress-edit:thread-live-1:progress-msg-1')

    const finalProgress = edits[edits.length - 1]!
    expect(finalProgress).toContain('✅ Done in 3s (1 tool) — **QA Runner**')
    expect(finalProgress).toContain('• ⚡ `run_command` bun test (1.5s)')
  })

  test('marks live progress card as Failed or Cancelled and falls back to static ack when disabled', async () => {
    const progressMessages: string[] = []
    const notices: string[] = []

    // 1. Cancelled running worker updates card to 🛑 Cancelled
    const mgrCancel = new SubagentManager({
      runtime: makeRuntime({ subagentLiveFeed: true, subagentLiveFeedIntervalMs: 50 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async () => {},
      sendProgressMessage: async (_chatId, content) => {
        progressMessages.push(content)
        return 'msg-cancel-1'
      },
      editProgressMessage: async (_chatId, _id, content) => {
        progressMessages.push(content)
        return true
      },
      spawnProcess: (_cmd, cwd) => {
        const script = `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          await Bun.sleep(60000);
        `
        return Bun.spawn([process.execPath, '-e', script], {
          cwd,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        })
      },
    })

    const spawned = mgrCancel.spawn({
      chatId: 'parent-chan',
      task: 'hang',
      role: 'Hung Worker',
      threadId: 'thread-cancel',
    })
    await Bun.sleep(20)
    mgrCancel.cancel(spawned.id)
    await mgrCancel.waitForIdle()

    expect(progressMessages[progressMessages.length - 1]).toContain('🛑 Cancelled — **Hung Worker**')

    // 1b. Failed worker updates card to ❌ Failed: ... right before error notice
    const failTimeline: string[] = []
    const failCards: string[] = []
    const mgrFail = new SubagentManager({
      runtime: makeRuntime({ subagentLiveFeed: true, subagentLiveFeedIntervalMs: 50 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async (_chatId, text) => {
        failTimeline.push(`error:${text.slice(0, 30)}`)
      },
      sendProgressMessage: async (_chatId, content) => {
        failTimeline.push('progress-send')
        failCards.push(content)
        return 'msg-fail-1'
      },
      editProgressMessage: async (_chatId, _id, content) => {
        failTimeline.push('progress-edit')
        failCards.push(content)
        return true
      },
      spawnProcess: (_cmd, cwd) => {
        const script = `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'ERROR', error: 'command failed with exit code 1', duration_seconds: 2.0 }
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

    mgrFail.spawn({
      chatId: 'parent-chan',
      task: 'fail cleanly',
      role: 'Deployer',
      threadId: 'thread-fail',
    })
    await mgrFail.waitForIdle()

    expect(failTimeline[0]).toBe('progress-send')
    expect(failTimeline[failTimeline.length - 2]).toBe('progress-edit')
    expect(failTimeline[failTimeline.length - 1]).toContain('error:Subagent')
    expect(failCards[failCards.length - 1]).toContain(
      '❌ Failed: command failed with exit code 1 — **Deployer**',
    )

    // 2. Disabled via subagentLiveFeed: false falls back to static formatThreadStartAck
    const mgrDisabled = new SubagentManager({
      runtime: makeRuntime({ subagentLiveFeed: false }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async () => {},
      deliverNotice: async (_chatId, text) => {
        notices.push(text)
      },
      sendProgressMessage: async () => {
        throw new Error('should not be called when subagentLiveFeed is false')
      },
      editProgressMessage: async () => {
        throw new Error('should not be called when subagentLiveFeed is false')
      },
      spawnProcess: (_cmd, cwd) => {
        const script = `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }));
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

    const disabledSpawn = mgrDisabled.spawn({
      chatId: 'parent-chan',
      task: 'quick',
      role: 'Static Worker',
      threadId: 'thread-disabled',
    })
    await mgrDisabled.waitForIdle()
    expect(notices).toEqual([formatThreadStartAck({ id: disabledSpawn.id, role: 'Static Worker' })])
  })
})
