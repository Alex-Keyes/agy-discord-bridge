import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AgySessionManager } from '../src/agy-session.ts'
import type { RuntimeConfig } from '../src/config.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'agy-resp-test-'): string {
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
    subagentStallTimeoutMs: 10_000,
    turnStallTimeoutMs: 200,
    subagentThreads: 'auto',
    discordLiveStatus: true,
    dashboardMode: 'off',
    idleTimeoutMs: 60_000,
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

function createScriptedSpawner(
  getBehavior: (spawnIndex: number, cmd: string[]) => 'hang' | 'ok' | 'noisy-no-reply',
) {
  let spawnIndex = 0
  return (cmd: string[], cwd: string) => {
    const idx = ++spawnIndex
    const mode = getBehavior(idx, cmd)
    const resumeIdx = cmd.indexOf('--conversation')
    const resumedId = resumeIdx >= 0 ? cmd[resumeIdx + 1] : ''
    const convId = resumedId || `conv-spawn-${idx}`

    let script: string
    if (mode === 'hang') {
      script = `
        const reader = Bun.stdin.stream().getReader();
        await reader.read();
        console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }));
        await Bun.sleep(60000);
      `
    } else if (mode === 'noisy-no-reply') {
      script = `
        const reader = Bun.stdin.stream().getReader();
        await reader.read();
        console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }));
        console.log(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: ${JSON.stringify(convId)},
            status: 'SUCCESS',
            response: 'NO_REPLY\\nNO_REPLY\\nActual helpful answer',
            duration_seconds: 0.05
          }
        }));
        await Bun.sleep(500);
      `
    } else {
      script = `
        const reader = Bun.stdin.stream().getReader();
        const dec = new TextDecoder();
        let buf = '';
        console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }));
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            const content = msg?.message?.content ?? '';
            console.log(JSON.stringify({
              event: 'result',
              result: {
                conversation_id: ${JSON.stringify(convId)},
                status: 'SUCCESS',
                response: 'echo:' + content + ' (conv=' + ${JSON.stringify(convId)} + ')',
                duration_seconds: 0.02
              }
            }));
          }
        }
      `
    }

    return Bun.spawn([process.execPath, '-e', script], {
      cwd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  }
}

describe('AgySessionManager responsiveness & stall recovery', () => {
  test('recovers stalled turn while preserving conversationId and immediately runs queued messages', async () => {
    const stateDir = makeTempDir()
    const spawnedCmds: string[][] = []

    const sessions = new AgySessionManager(makeRuntime({ turnStallTimeoutMs: 180 }), {
      stateDir,
      spawnProcess: createScriptedSpawner((idx, cmd) => {
        spawnedCmds.push(cmd)
        return idx === 1 ? 'hang' : 'ok'
      }),
    })

    const session = sessions.get('thread-1')
    const startedEvents: string[] = []

    const firstTurn = session.send('launch interactive prompt', undefined, {
      onStart: () => startedEvents.push('first'),
    })
    const secondTurn = session.send("How's it going?", undefined, {
      onStart: () => startedEvents.push('second'),
    })

    // First turn should fail with stall error after ~180ms
    let firstErr: Error | undefined
    try {
      await firstTurn
    } catch (err) {
      firstErr = err as Error
    }
    expect(firstErr?.message).toContain('Turn stalled')

    // Second turn must NOT be dropped — it should automatically resume the saved conversationId
    const secondRes = await secondTurn
    expect(secondRes.response).toBe("echo:How's it going? (conv=conv-spawn-1)")
    expect(startedEvents).toEqual(['first', 'second'])
    expect(spawnedCmds).toHaveLength(2)
    expect(spawnedCmds[1]).toContain('--conversation')
    expect(spawnedCmds[1]).toContain('conv-spawn-1')

    sessions.disposeAll()
  })

  test('settles stalled turn gracefully without error when agent already replied via MCP tool', async () => {
    const stateDir = makeTempDir()
    const sessions = new AgySessionManager(makeRuntime({ turnStallTimeoutMs: 180 }), {
      stateDir,
      spawnProcess: createScriptedSpawner(idx => (idx === 1 ? 'hang' : 'ok')),
    })

    const session = sessions.get('thread-rl')
    const firstTurn = session.send('start overnight training')
    // Simulate agent calling discord.reply("Overnight run is LIVE!") before turn hangs on background task
    await Bun.sleep(40)
    sessions.markReplied('thread-rl')

    const followUp = session.send("How's it going?")

    const firstRes = await firstTurn
    expect(firstRes.repliedViaTool).toBe(true)
    expect(firstRes.status).toBe('STALLED_AFTER_REPLY')

    const followUpRes = await followUp
    expect(followUpRes.response).toContain("echo:How's it going?")
    expect(followUpRes.response).toContain('conv-spawn-1')

    sessions.disposeAll()
  })

  test('seedConversation seeds an existing idle uninitialized ChatSession but does not overwrite an active conversation', async () => {
    const stateDir = makeTempDir()
    const sessions = new AgySessionManager(makeRuntime(), {
      stateDir,
      spawnProcess: createScriptedSpawner(() => 'ok'),
    })

    // Simulate `!agy status` touching sessions.get(threadId) BEFORE the worker finishes
    const preTouched = sessions.get('thread-handoff')
    expect(preTouched.conversationId).toBeUndefined()

    // Worker finishes and seeds its conversationId
    sessions.seedConversation('thread-handoff', {
      conversationId: 'worker-conv-999',
      cwd: '/tmp',
      permissionMode: 'always-proceed',
      updatedAt: new Date().toISOString(),
    })

    expect(preTouched.conversationId).toBe('worker-conv-999')
    expect(preTouched.cwd).toBe('/tmp')

    // Subsequent seed attempt must NOT clobber the already-seeded conversationId
    sessions.seedConversation('thread-handoff', {
      conversationId: 'should-not-overwrite',
      cwd: '/var/tmp',
      permissionMode: 'always-proceed',
      updatedAt: new Date().toISOString(),
    })
    expect(preTouched.conversationId).toBe('worker-conv-999')

    sessions.disposeAll()
  })

  test('strips leaked leading NO_REPLY lines from multi-step responses', async () => {
    const stateDir = makeTempDir()
    const sessions = new AgySessionManager(makeRuntime({ turnStallTimeoutMs: 5000 }), {
      stateDir,
      spawnProcess: createScriptedSpawner(() => 'noisy-no-reply'),
    })

    const res = await sessions.get('thread-clean').send('run cluster')
    expect(res.response).toBe('Actual helpful answer')

    sessions.disposeAll()
  })
})
