import { afterEach, describe, expect, test } from 'bun:test'
import { ChannelType, PermissionFlagsBits, type Client } from 'discord.js'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AccessStore, defaultAccess, saveAccessFile } from '../src/config.ts'
import { DiscordToolbox, type ToolCaller } from '../src/discord-tools.ts'
import { GitHubPrWatcher } from '../src/pr-watcher.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-thread-archive-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

interface MockThread {
  id: string
  parentId: string
  ownerId?: string | null
  type: ChannelType
  archived: boolean
  locked: boolean
  sentMessages: string[]
  editCalls: Array<Record<string, unknown>>
  editError?: Error & { code?: number }
  isTextBased(): boolean
  isThread(): boolean
  permissionsFor?: (target: unknown) => { has(bit: bigint): boolean } | null
  send(opts: { content: string }): Promise<{ id: string }>
  edit(opts: Record<string, unknown>): Promise<MockThread>
  messages: {
    fetch(id: string): Promise<{ id: string; edit(text: string): Promise<{ id: string }> }>
  }
}

function createMockThread(
  id: string,
  parentId: string,
  opts?: {
    archived?: boolean
    locked?: boolean
    ownerId?: string | null
    hasManageThreads?: boolean
  },
): MockThread {
  let msgSeq = 0
  const thread: MockThread = {
    id,
    parentId,
    ...(opts?.ownerId !== undefined ? { ownerId: opts.ownerId } : {}),
    type: ChannelType.PublicThread,
    archived: opts?.archived ?? false,
    locked: opts?.locked ?? false,
    sentMessages: [],
    editCalls: [],
    isTextBased: () => true,
    isThread: () => true,
    ...(opts?.hasManageThreads !== undefined
      ? {
          permissionsFor: () => ({
            has: (bit: bigint) =>
              bit === PermissionFlagsBits.ManageThreads ? Boolean(opts.hasManageThreads) : false,
          }),
        }
      : {}),
    async send(payload) {
      thread.sentMessages.push(payload.content)
      return { id: `msg-${++msgSeq}` }
    },
    async edit(payload) {
      if (thread.editError) throw thread.editError
      thread.editCalls.push(payload)
      if (typeof payload.archived === 'boolean') thread.archived = payload.archived
      if (typeof payload.locked === 'boolean') thread.locked = payload.locked
      return thread
    },
    messages: {
      async fetch(msgId) {
        return {
          id: msgId,
          async edit(_text) {
            return { id: msgId }
          },
        }
      },
    },
  }
  return thread
}

function createMockTextChannel(id: string) {
  let threadSeq = 0
  return {
    id,
    type: ChannelType.GuildText,
    isTextBased: () => true,
    isThread: () => false,
    threads: {
      async create(opts: { name: string }) {
        return { id: `created-thread-${++threadSeq}`, name: opts.name }
      },
    },
  }
}

function setupToolbox(
  channels: Map<string, unknown>,
  allowedGroups: string[],
  options?: { botUserId?: string },
) {
  const stateDir = makeTempDir()
  const access = defaultAccess()
  for (const g of allowedGroups) {
    access.groups[g] = { requireMention: false, allowFrom: ['u1'] }
  }
  saveAccessFile(access, stateDir)
  const accessStore = new AccessStore(stateDir, false)

  const replyEvents: Array<{
    chatId: string
    parentChannelId: string | null | undefined
    caller: ToolCaller
  }> = []
  const threadMessages: Array<{
    threadId: string
    parentChannelId: string | null | undefined
    text: string
  }> = []
  const archivedThreads: string[] = []

  const mockClient = {
    ...(options?.botUserId ? { user: { id: options.botUserId } } : {}),
    channels: {
      async fetch(id: string) {
        return channels.get(id) ?? null
      },
    },
  } as unknown as Client

  const toolbox = new DiscordToolbox(
    mockClient,
    accessStore,
    (chatId, parentChannelId, caller) => {
      replyEvents.push({ chatId, parentChannelId, caller })
    },
    {
      subagentThreadMode: 'auto',
      onThreadMessage: (threadId, parentChannelId, text) => {
        threadMessages.push({ threadId, parentChannelId, text })
      },
      onThreadArchived: threadId => {
        archivedThreads.push(threadId)
      },
    },
  )

  return { toolbox, replyEvents, threadMessages, archivedThreads }
}

describe('DiscordToolbox archive_thread & watch_pr', () => {
  test('archive_thread posts optional final message before archiving, supports locked and chat_id alias', async () => {
    const thread = createMockThread('thread-1', 'parent-1')
    const { toolbox, replyEvents, archivedThreads } = setupToolbox(
      new Map([['thread-1', thread]]),
      ['parent-1'],
    )

    const res = await toolbox.callTool(
      'archive_thread',
      {
        chat_id: 'thread-1',
        message: 'PR #42 merged — closing out!',
        locked: true,
        reason: 'PR merged',
      },
      { kind: 'subagent', subagentId: 'sa-123' },
    )

    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain('thread thread-1 archived and locked')
    expect(res.content[0]?.text).toContain('final message sent')
    expect(thread.sentMessages).toEqual(['PR #42 merged — closing out!'])
    expect(thread.editCalls).toEqual([{ archived: true, locked: true, reason: 'PR merged' }])
    expect(thread.archived).toBe(true)
    expect(thread.locked).toBe(true)
    expect(archivedThreads).toEqual(['thread-1'])
    // parentChannelId must be null so only the thread's own session has fallback reply suppressed
    expect(replyEvents).toEqual([
      { chatId: 'thread-1', parentChannelId: null, caller: { kind: 'subagent', subagentId: 'sa-123' } },
    ])
  })

  test('archive_thread rejects non-thread channels and non-allowlisted threads', async () => {
    const guildCh = createMockTextChannel('parent-1')
    const unallowedThread = createMockThread('thread-x', 'unallowed-parent')
    const { toolbox } = setupToolbox(
      new Map<string, unknown>([
        ['parent-1', guildCh],
        ['thread-x', unallowedThread],
      ]),
      ['parent-1'],
    )

    const nonThreadRes = await toolbox.callTool('archive_thread', { thread_id: 'parent-1' })
    expect(nonThreadRes.isError).toBe(true)
    expect(nonThreadRes.content[0]?.text).toContain('is not a thread')

    const unallowedRes = await toolbox.callTool('archive_thread', { thread_id: 'thread-x' })
    expect(unallowedRes.isError).toBe(true)
    expect(unallowedRes.content[0]?.text).toContain('not allowlisted')
  })

  test('archiveThread with skipIfArchived does not send messages to an already-archived thread', async () => {
    const thread = createMockThread('thread-old', 'parent-1', { archived: true })
    const { toolbox } = setupToolbox(new Map([['thread-old', thread]]), ['parent-1'])

    const outcome = await toolbox.archiveThread('thread-old', {
      message: '✅ PR #7 merged — archiving thread.',
      skipIfArchived: true,
    })

    expect(outcome.alreadyArchived).toBe(true)
    expect(thread.sentMessages).toEqual([])
    expect(thread.editCalls).toEqual([])
  })

  test('archive_thread surfaces helpful Manage Threads error on Discord 50013', async () => {
    const thread = createMockThread('thread-perm', 'parent-1')
    const permErr = new Error('Missing Permissions') as Error & { code?: number }
    permErr.code = 50013
    thread.editError = permErr

    const { toolbox } = setupToolbox(new Map([['thread-perm', thread]]), ['parent-1'])
    const res = await toolbox.callTool('archive_thread', { thread_id: 'thread-perm' })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('Manage Threads')
  })

  test('archiveThread pre-checks Manage Threads permission before posting finalMessage', async () => {
    const nonOwnedNoPerm = createMockThread('thread-noperm', 'parent-1', {
      ownerId: 'human-1',
      hasManageThreads: false,
    })
    const ownedNoPerm = createMockThread('thread-owned', 'parent-1', {
      ownerId: 'bot-1',
      hasManageThreads: false,
    })
    const nonOwnedWithPerm = createMockThread('thread-managed', 'parent-1', {
      ownerId: 'human-1',
      hasManageThreads: true,
    })

    const { toolbox } = setupToolbox(
      new Map<string, unknown>([
        ['thread-noperm', nonOwnedNoPerm],
        ['thread-owned', ownedNoPerm],
        ['thread-managed', nonOwnedWithPerm],
      ]),
      ['parent-1'],
      { botUserId: 'bot-1' },
    )

    // Missing permission on someone else's thread -> fails BEFORE sending finalMessage
    await expect(
      toolbox.archiveThread('thread-noperm', {
        message: '✅ PR #42 merged — archiving thread.',
      }),
    ).rejects.toThrow(
      'Missing Permissions — check that the bot has Manage Threads permission in this channel',
    )
    expect(nonOwnedNoPerm.sentMessages).toEqual([])
    expect(nonOwnedNoPerm.editCalls).toEqual([])
    expect(nonOwnedNoPerm.archived).toBe(false)

    // Bot owns the thread -> succeeds even without Manage Threads permission
    const ownedRes = await toolbox.archiveThread('thread-owned', {
      message: '✅ PR #43 merged — archiving thread.',
    })
    expect(ownedRes.sentMessageIds).toHaveLength(1)
    expect(ownedNoPerm.sentMessages).toEqual(['✅ PR #43 merged — archiving thread.'])
    expect(ownedNoPerm.archived).toBe(true)

    // Bot has Manage Threads permission on someone else's thread -> succeeds
    const managedRes = await toolbox.archiveThread('thread-managed', {
      message: '✅ PR #44 merged — archiving thread.',
    })
    expect(managedRes.sentMessageIds).toHaveLength(1)
    expect(nonOwnedWithPerm.sentMessages).toEqual(['✅ PR #44 merged — archiving thread.'])
    expect(nonOwnedWithPerm.archived).toBe(true)
  })

  test('detects PR URLs from reply, edit_message, and spawn_subagent, and supports watch_pr tool', async () => {
    const thread = createMockThread('thread-pr', 'parent-1')
    const parent = createMockTextChannel('parent-1')
    const { toolbox, threadMessages } = setupToolbox(
      new Map<string, unknown>([
        ['thread-pr', thread],
        ['parent-1', parent],
      ]),
      ['parent-1'],
    )

    const prWatcher = new GitHubPrWatcher({
      persist: false,
      checkPrStatus: async () => ({ state: 'OPEN' }),
      archiveThread: async () => {},
      log: () => {},
      logError: () => {},
    })
    toolbox.setPrWatchHandler(prWatcher)
    toolbox.setSubagentHandler({
      spawn(req) {
        return {
          id: 'sa-test01',
          role: req.role ?? 'Worker',
          status: 'running',
          threadId: req.threadId,
        }
      },
      list: () => '',
      cancel: () => ({ cancelled: true, message: 'ok' }),
    })

    // reply in thread emits onThreadMessage
    await toolbox.callTool('reply', {
      chat_id: 'thread-pr',
      text: 'PR opened: https://github.com/org/repo/pull/12',
    })
    // edit_message in thread emits onThreadMessage
    await toolbox.callTool('edit_message', {
      chat_id: 'thread-pr',
      message_id: 'msg-1',
      text: 'Updated: https://github.com/org/repo/pull/13',
    })
    // spawn_subagent into auto-created thread emits onThreadMessage with task
    await toolbox.callTool('spawn_subagent', {
      chat_id: 'parent-1',
      role: 'PR Reviewer',
      task: 'Review https://github.com/org/repo/pull/14',
    })

    expect(threadMessages).toEqual([
      {
        threadId: 'thread-pr',
        parentChannelId: 'parent-1',
        text: 'PR opened: https://github.com/org/repo/pull/12',
      },
      {
        threadId: 'thread-pr',
        parentChannelId: 'parent-1',
        text: 'Updated: https://github.com/org/repo/pull/13',
      },
      {
        threadId: 'created-thread-1',
        parentChannelId: 'parent-1',
        text: 'Review https://github.com/org/repo/pull/14',
      },
    ])

    // Explicit watch_pr tool links and unwatches
    const watchRes = await toolbox.callTool('watch_pr', {
      thread_id: 'thread-pr',
      pr_url: 'https://github.com/org/repo/pull/99',
    })
    expect(watchRes.isError).toBeUndefined()
    expect(prWatcher.size).toBe(1)

    const unwatchRes = await toolbox.callTool('watch_pr', {
      thread_id: 'thread-pr',
      unwatch: true,
    })
    expect(unwatchRes.isError).toBeUndefined()
    expect(prWatcher.size).toBe(0)
  })
})
