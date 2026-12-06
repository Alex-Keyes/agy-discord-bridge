import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AgySessionManager } from '../src/agy-session.ts'
import {
  AgyAuthRequiredError,
  AuthAlertTracker,
  isAuthErrorText,
  isAuthPromptStderrLine,
  isAuthRequiredError,
} from '../src/auth-guard.ts'
import type { RuntimeConfig } from '../src/config.ts'
import { SubagentManager } from '../src/subagent-manager.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'agy-auth-test-'): string {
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
    turnStallTimeoutMs: 10_000,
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

function createAuthPromptSpawner(mode: 'auth-hang' | 'ok') {
  return (_cmd: string[], cwd: string) => {
    const script =
      mode === 'auth-hang'
        ? `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          process.stderr.write('Authentication required. Please visit the URL to log in:\\n');
          process.stderr.write('https://accounts.google.com/o/oauth2/auth?state=fake\\n');
          process.stderr.write('Waiting for authentication (timeout 60s)...\\n');
          await Bun.sleep(60000);
          process.exit(1);
        `
        : `
          const reader = Bun.stdin.stream().getReader();
          await reader.read();
          console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-recovered' }));
          console.log(JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-recovered', status: 'SUCCESS', response: 'back online', duration_seconds: 0.05 }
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

describe('auth-guard helpers', () => {
  test('detects agy OAuth stderr prompts and error strings', () => {
    expect(isAuthPromptStderrLine('Authentication required. Please visit the URL to log in:')).toBe(true)
    expect(isAuthPromptStderrLine('Waiting for authentication (timeout 60s)...')).toBe(true)
    expect(isAuthPromptStderrLine('error: authentication failed or timed out')).toBe(true)
    expect(isAuthPromptStderrLine('Or, paste the authorization code here and press Enter:')).toBe(true)
    expect(isAuthPromptStderrLine('normal debug stderr line')).toBe(false)

    expect(isAuthErrorText('You are not logged into Antigravity.')).toBe(true)
    expect(isAuthErrorText('rpc error: code = UNAUTHENTICATED')).toBe(true)
    expect(isAuthErrorText('oauth2: invalid_grant')).toBe(true)
    expect(isAuthErrorText('network timeout')).toBe(false)
  })

  test('AuthAlertTracker rate-limits alerts during outage and resets on recovery', () => {
    const tracker = new AuthAlertTracker(10_000)
    expect(tracker.isExpired).toBe(false)

    expect(tracker.recordFailure(1000)).toBe(true)
    expect(tracker.isExpired).toBe(true)
    expect(tracker.recordFailure(2000)).toBe(false)
    expect(tracker.recordFailure(10_999)).toBe(false)
    expect(tracker.recordFailure(11_000)).toBe(true)

    expect(tracker.markRecovered()).toBe(true)
    expect(tracker.isExpired).toBe(false)
    expect(tracker.markRecovered()).toBe(false)

    // After recovery, the next failure alerts immediately
    expect(tracker.recordFailure(11_500)).toBe(true)
  })
})

describe('AgySessionManager auth fast-fail', () => {
  test('fails fast on OAuth prompt without waiting 60s and preserves saved conversationId', async () => {
    const stateDir = makeTempDir()
    writeFileSync(
      join(stateDir, 'sessions.json'),
      JSON.stringify({
        chat1: {
          conversationId: 'keep-this-conv-id',
          cwd: process.cwd(),
          permissionMode: 'always-proceed',
          updatedAt: new Date().toISOString(),
        },
      }),
    )

    const authEvents: Array<{ chatId: string; err: AgyAuthRequiredError }> = []
    let recoveredCount = 0
    let currentMode: 'auth-hang' | 'ok' = 'auth-hang'

    const sessions = new AgySessionManager(makeRuntime(), {
      stateDir,
      onAuthRequired: (chatId, err) => authEvents.push({ chatId, err }),
      onAuthRecovered: () => {
        recoveredCount++
      },
      spawnProcess: (cmd, cwd) => createAuthPromptSpawner(currentMode)(cmd, cwd),
    })

    const t0 = Date.now()
    let caught: unknown
    try {
      await sessions.get('chat1').send('hello')
    } catch (err) {
      caught = err
    }
    const elapsed = Date.now() - t0

    expect(isAuthRequiredError(caught)).toBe(true)
    expect(elapsed).toBeLessThan(2000)
    expect(authEvents).toHaveLength(1)
    expect(authEvents[0]!.chatId).toBe('chat1')
    // Must NOT wipe the saved conversation ID or trigger a fresh-session retry
    expect(sessions.get('chat1').conversationId).toBe('keep-this-conv-id')

    // Once re-authenticated, next message recovers cleanly without restart
    currentMode = 'ok'
    const res = await sessions.get('chat1').send('hello again')
    expect(res.response).toBe('back online')
    expect(recoveredCount).toBeGreaterThanOrEqual(1)

    sessions.disposeAll()
  })
})

describe('SubagentManager auth fast-fail', () => {
  test('kills subagent immediately on OAuth prompt and fires onAuthRequired', async () => {
    const errors: string[] = []
    const authChats: string[] = []

    const mgr = new SubagentManager({
      runtime: makeRuntime({ maxSubagents: 1, subagentTimeoutMs: 30_000 }),
      createWorkerRuntimeDir: id => makeTempDir(`worker-${id}-`),
      getChatDefaults: () => ({ cwd: process.cwd(), permissionMode: 'always-proceed' }),
      deliverText: async () => {},
      deliverError: async (_chatId, text) => {
        errors.push(text)
      },
      onAuthRequired: chatId => authChats.push(chatId),
      spawnProcess: createAuthPromptSpawner('auth-hang'),
    })

    const t0 = Date.now()
    mgr.spawn({ chatId: 'c1', task: 'do work', role: 'Worker' })
    await mgr.waitForIdle()
    const elapsed = Date.now() - t0

    expect(elapsed).toBeLessThan(2000)
    expect(authChats).toEqual(['c1'])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('Antigravity CLI authentication expired')
  })
})
