import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  AccessStore,
  assertSendable,
  clearBotToken,
  defaultAccess,
  issuePairingCode,
  loadRuntimeConfig,
  pruneExpiredPending,
  readAccessFile,
  readStoredToken,
  safeAttachmentName,
  saveAccessFile,
  saveBotToken,
} from '../src/config.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-discord-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('pairing and access store', () => {
  test('issues code, allows 1 resend, then drops; caps pending at 3', () => {
    const access = defaultAccess()
    const now = 1_700_000_000_000

    const first = issuePairingCode(access, 'u1', 'alice', 'dm1', now)
    expect(first.action).toBe('pair')
    if (first.action === 'pair') {
      expect(first.isResend).toBe(false)
      expect(first.code).toHaveLength(6)
    }

    const second = issuePairingCode(access, 'u1', 'alice', 'dm1', now + 1000)
    expect(second.action).toBe('pair')
    if (second.action === 'pair' && first.action === 'pair') {
      expect(second.isResend).toBe(true)
      expect(second.code).toBe(first.code)
    }

    // 3rd attempt from same user is silently dropped
    expect(issuePairingCode(access, 'u1', 'alice', 'dm1', now + 2000)).toEqual({ action: 'drop' })

    // 2nd & 3rd distinct users succeed, 4th is dropped (cap 3)
    expect(issuePairingCode(access, 'u2', 'bob', 'dm2', now).action).toBe('pair')
    expect(issuePairingCode(access, 'u3', 'carol', 'dm3', now).action).toBe('pair')
    expect(issuePairingCode(access, 'u4', 'dave', 'dm4', now)).toEqual({ action: 'drop' })

    // Expiration prunes all entries after TTL
    expect(pruneExpiredPending(access, now + 60 * 60 * 1000 + 1)).toBe(true)
    expect(Object.keys(access.pending)).toHaveLength(0)
  })

  test('static mode downgrades pairing to allowlist and ignores runtime disk edits', () => {
    const dir = makeTempDir()
    const initial = defaultAccess()
    initial.allowFrom = ['111']
    saveAccessFile(initial, dir)

    const store = new AccessStore(dir, true)
    const loaded = store.load()
    expect(loaded.dmPolicy).toBe('allowlist')
    expect(loaded.allowFrom).toEqual(['111'])

    // Disk edits after boot are ignored in static mode
    const mutated = defaultAccess()
    mutated.allowFrom = ['999']
    saveAccessFile(mutated, dir)
    expect(store.load().allowFrom).toEqual(['111'])
  })

  test('corrupt access.json is moved aside instead of crashing', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'access.json'), '{not valid json')
    const recovered = readAccessFile(dir)
    expect(recovered.dmPolicy).toBe('pairing')
    const files = readdirSync(dir)
    expect(files.some(f => f.startsWith('access.json.corrupt-'))).toBe(true)
  })

  test('preserves group responseMode across save and read', () => {
    const dir = makeTempDir()
    const access = defaultAccess()
    access.groups['123456'] = {
      requireMention: false,
      responseMode: 'dynamic',
      allowFrom: ['u1'],
    }
    saveAccessFile(access, dir)
    const loaded = readAccessFile(dir)
    expect(loaded.groups['123456']).toEqual({
      requireMention: false,
      responseMode: 'dynamic',
      allowFrom: ['u1'],
    })
  })
})

describe('security guards and token storage', () => {
  test('assertSendable blocks state files but allows inbox files', () => {
    const dir = makeTempDir()
    const envPath = join(dir, '.env')
    const accessPath = join(dir, 'access.json')
    const inboxDir = join(dir, 'inbox')
    mkdirSync(inboxDir, { recursive: true })
    const inboxFile = join(inboxDir, 'photo.png')

    writeFileSync(envPath, 'DISCORD_BOT_TOKEN=secret\n')
    writeFileSync(accessPath, '{}')
    writeFileSync(inboxFile, 'png')

    expect(() => assertSendable(envPath, dir)).toThrow('refusing to send channel state')
    expect(() => assertSendable(accessPath, dir)).toThrow('refusing to send channel state')
    expect(() => assertSendable(inboxFile, dir)).not.toThrow()
  })

  test('safeAttachmentName strips delimiter characters', () => {
    expect(safeAttachmentName('evil];\n[name.png', '123')).toBe('evil____name.png')
    expect(safeAttachmentName(null, '123')).toBe('123')
  })

  test('saveBotToken and clearBotToken preserve other keys', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, '.env'), 'OTHER_KEY=keep\n')
    saveBotToken('MTIzTestToken', dir)
    const prevEnv = process.env.DISCORD_BOT_TOKEN
    delete process.env.DISCORD_BOT_TOKEN
    try {
      expect(readStoredToken(dir).token).toBe('MTIzTestToken')
      clearBotToken(dir)
      expect(readStoredToken(dir).token).toBeUndefined()
    } finally {
      if (prevEnv !== undefined) process.env.DISCORD_BOT_TOKEN = prevEnv
    }
  })

  test('loadRuntimeConfig defaults coordinatorEffort to low and subagentEffort to high when subagents are enabled', () => {
    const dir = makeTempDir()
    const keys = [
      'DISCORD_BOT_TOKEN',
      'AGY_SUBAGENTS',
      'AGY_MODEL',
      'AGY_COORDINATOR_MODEL',
      'AGY_SUBAGENT_MODEL',
      'AGY_EFFORT',
      'AGY_COORDINATOR_EFFORT',
      'AGY_SUBAGENT_EFFORT',
      'AGY_IDLE_TIMEOUT_MS',
      'AGY_PREWARM_SESSIONS',
      'AGY_PREWARM_CHANNELS',
      'AGY_PREWARM_MAX',
      'AGY_STREAM_REPLIES',
      'AGY_STREAM_EDIT_INTERVAL_MS',
      'AGY_SUBAGENT_TIMEOUT_MS',
      'AGY_SUBAGENT_STALL_TIMEOUT_MS',
      'AGY_TURN_STALL_TIMEOUT_MS',
      'AGY_SUBAGENT_THREADS',
      'AGY_SUBAGENT_LIVE_FEED',
      'AGY_SUBAGENT_LIVE_FEED_INTERVAL_MS',
      'AGY_DISCORD_LIVE_STATUS',
      'AGY_DASHBOARD',
      'AGY_PR_WATCH',
      'AGY_PR_WATCH_INTERVAL_MS',
      'AGY_PR_WATCH_ARCHIVE_ON_CLOSE',
      'GH_BIN',
    ] as const
    const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]))
    try {
      process.env.DISCORD_BOT_TOKEN = 'test-token'
      delete process.env.AGY_SUBAGENTS
      delete process.env.AGY_MODEL
      delete process.env.AGY_COORDINATOR_MODEL
      delete process.env.AGY_SUBAGENT_MODEL
      delete process.env.AGY_EFFORT
      delete process.env.AGY_COORDINATOR_EFFORT
      delete process.env.AGY_SUBAGENT_EFFORT
      delete process.env.AGY_IDLE_TIMEOUT_MS
      delete process.env.AGY_PREWARM_SESSIONS
      delete process.env.AGY_PREWARM_CHANNELS
      delete process.env.AGY_PREWARM_MAX
      delete process.env.AGY_STREAM_REPLIES
      delete process.env.AGY_STREAM_EDIT_INTERVAL_MS
      delete process.env.AGY_SUBAGENT_TIMEOUT_MS
      delete process.env.AGY_SUBAGENT_STALL_TIMEOUT_MS
      delete process.env.AGY_TURN_STALL_TIMEOUT_MS
      delete process.env.AGY_SUBAGENT_THREADS
      delete process.env.AGY_SUBAGENT_LIVE_FEED
      delete process.env.AGY_SUBAGENT_LIVE_FEED_INTERVAL_MS
      delete process.env.AGY_DISCORD_LIVE_STATUS
      delete process.env.AGY_DASHBOARD
      delete process.env.AGY_PR_WATCH
      delete process.env.AGY_PR_WATCH_INTERVAL_MS
      delete process.env.AGY_PR_WATCH_ARCHIVE_ON_CLOSE
      delete process.env.GH_BIN

      const cfg = loadRuntimeConfig(dir)
      expect(cfg.subagentsEnabled).toBe(true)
      expect(cfg.coordinatorModel).toBeUndefined()
      expect(cfg.subagentModel).toBeUndefined()
      expect(cfg.coordinatorEffort).toBe('low')
      expect(cfg.subagentEffort).toBe('high')
      expect(cfg.idleTimeoutMs).toBe(4 * 60 * 60 * 1000)
      expect(cfg.prewarmSessions).toBe(true)
      expect(cfg.prewarmChannels).toEqual([])
      expect(cfg.prewarmMaxChannels).toBe(3)
      expect(cfg.streamReplies).toBe(true)
      expect(cfg.streamEditIntervalMs).toBe(700)
      expect(cfg.subagentTimeoutMs).toBe(0)
      expect(cfg.subagentStallTimeoutMs).toBe(10 * 60 * 1000)
      expect(cfg.turnStallTimeoutMs).toBe(10 * 60 * 1000)
      expect(cfg.subagentThreads).toBe('auto')
      expect(cfg.subagentLiveFeed).toBe(true)
      expect(cfg.subagentLiveFeedIntervalMs).toBe(2500)
      expect(cfg.discordLiveStatus).toBe(true)
      expect(cfg.dashboardMode).toBe('auto')
      expect(cfg.prWatchEnabled).toBe(true)
      expect(cfg.prWatchIntervalMs).toBe(60_000)
      expect(cfg.prWatchArchiveOnClose).toBe(false)
      expect(cfg.ghBin).toBe('gh')

      process.env.AGY_COORDINATOR_MODEL = 'gemini-4-hydrogen-low'
      process.env.AGY_COORDINATOR_EFFORT = 'medium'
      process.env.AGY_SUBAGENT_EFFORT = 'xhigh'
      process.env.AGY_IDLE_TIMEOUT_MS = '0'
      process.env.AGY_PREWARM_SESSIONS = 'false'
      process.env.AGY_PREWARM_CHANNELS = '111, 222 , 333'
      process.env.AGY_PREWARM_MAX = '5'
      process.env.AGY_STREAM_REPLIES = 'false'
      process.env.AGY_STREAM_EDIT_INTERVAL_MS = '800'
      process.env.AGY_SUBAGENT_THREADS = 'off'
      process.env.AGY_SUBAGENT_LIVE_FEED = 'false'
      process.env.AGY_SUBAGENT_LIVE_FEED_INTERVAL_MS = '3000'
      process.env.AGY_DISCORD_LIVE_STATUS = 'false'
      process.env.AGY_DASHBOARD = 'off'
      process.env.AGY_PR_WATCH = 'false'
      process.env.AGY_PR_WATCH_INTERVAL_MS = '30000'
      process.env.AGY_PR_WATCH_ARCHIVE_ON_CLOSE = 'true'
      process.env.GH_BIN = '/usr/local/bin/gh'
      const custom = loadRuntimeConfig(dir)
      expect(custom.coordinatorModel).toBe('gemini-4-hydrogen-low')
      expect(custom.subagentModel).toBeUndefined()
      expect(custom.coordinatorEffort).toBe('medium')
      expect(custom.subagentEffort).toBe('xhigh')
      expect(custom.idleTimeoutMs).toBe(0)
      expect(custom.prewarmSessions).toBe(false)
      expect(custom.prewarmChannels).toEqual(['111', '222', '333'])
      expect(custom.prewarmMaxChannels).toBe(5)
      expect(custom.streamReplies).toBe(false)
      expect(custom.streamEditIntervalMs).toBe(800)

      // Too-fast edit intervals fall back to safe default (700ms)
      process.env.AGY_STREAM_EDIT_INTERVAL_MS = '50'
      expect(loadRuntimeConfig(dir).streamEditIntervalMs).toBe(700)
      expect(custom.subagentThreads).toBe('off')
      expect(custom.subagentLiveFeed).toBe(false)
      expect(custom.subagentLiveFeedIntervalMs).toBe(3000)
      expect(custom.discordLiveStatus).toBe(false)

      // Out-of-bounds live feed edit interval falls back to safe default (2500ms)
      process.env.AGY_SUBAGENT_LIVE_FEED_INTERVAL_MS = '200'
      expect(loadRuntimeConfig(dir).subagentLiveFeedIntervalMs).toBe(2500)
      expect(custom.dashboardMode).toBe('off')
      expect(custom.prWatchEnabled).toBe(false)
      expect(custom.prWatchIntervalMs).toBe(30_000)
      expect(custom.prWatchArchiveOnClose).toBe(true)
      expect(custom.ghBin).toBe('/usr/local/bin/gh')

      process.env.AGY_PR_WATCH_INTERVAL_MS = '0'
      expect(loadRuntimeConfig(dir).prWatchIntervalMs).toBe(0)

      process.env.AGY_TURN_STALL_TIMEOUT_MS = '120000'
      expect(loadRuntimeConfig(dir).turnStallTimeoutMs).toBe(120_000)
      process.env.AGY_TURN_STALL_TIMEOUT_MS = '0'
      expect(loadRuntimeConfig(dir).turnStallTimeoutMs).toBe(0)
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
    }
  })
})
