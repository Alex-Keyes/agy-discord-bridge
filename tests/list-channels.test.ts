import { afterEach, describe, expect, test } from 'bun:test'
import { ChannelType, PermissionFlagsBits, type Client } from 'discord.js'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AccessStore, type GroupPolicy, defaultAccess, saveAccessFile } from '../src/config.ts'
import { DiscordToolbox } from '../src/discord-tools.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-list-channels-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

interface MockGuildChannel {
  id: string
  name: string
  type: ChannelType
  parentId: string | null
  rawPosition: number
  guild?: MockGuild
  parent?: { name: string } | null
  isTextBased(): boolean
  isThread(): boolean
  permissionsFor?(target: unknown): { has(bit: bigint): boolean } | null
}

interface MockGuild {
  id: string
  name: string
  members: { me: { id: string } }
  channels: {
    fetch(): Promise<Map<string, MockGuildChannel | null>>
  }
}

function makeGuildChannel(opts: {
  id: string
  name: string
  type: ChannelType
  parentId?: string | null
  rawPosition?: number
  canView?: boolean
  guild?: MockGuild
}): MockGuildChannel {
  const isText =
    opts.type === ChannelType.GuildText || opts.type === ChannelType.GuildAnnouncement
  return {
    id: opts.id,
    name: opts.name,
    type: opts.type,
    parentId: opts.parentId ?? null,
    rawPosition: opts.rawPosition ?? 0,
    guild: opts.guild,
    isTextBased: () => isText,
    isThread: () => false,
    ...(opts.canView !== undefined
      ? {
          permissionsFor: () => ({
            has: (bit: bigint) =>
              bit === PermissionFlagsBits.ViewChannel ? opts.canView! : false,
          }),
        }
      : {}),
  }
}

function makeMockGuild(
  id: string,
  name: string,
  channels: MockGuildChannel[],
  options?: { fetchError?: Error },
): MockGuild {
  const guild: MockGuild = {
    id,
    name,
    members: { me: { id: 'bot-1' } },
    channels: {
      async fetch() {
        if (options?.fetchError) throw options.fetchError
        return new Map(channels.map(c => [c.id, c]))
      },
    },
  }
  for (const ch of channels) {
    ch.guild = guild
  }
  return guild
}

function setupToolbox(opts: {
  channels: Map<string, unknown>
  groups?: Record<string, GroupPolicy>
  allowFrom?: string[]
  dmPolicy?: 'pairing' | 'allowlist' | 'disabled'
}) {
  const stateDir = makeTempDir()
  const access = defaultAccess()
  access.dmPolicy = opts.dmPolicy ?? 'allowlist'
  access.allowFrom = opts.allowFrom ?? ['user-1']
  access.groups = opts.groups ?? {}
  saveAccessFile(access, stateDir)
  const accessStore = new AccessStore(stateDir, false)

  const mockClient = {
    user: { id: 'bot-1' },
    channels: {
      async fetch(id: string) {
        return opts.channels.get(id) ?? null
      },
    },
  } as unknown as Client

  return new DiscordToolbox(mockClient, accessStore)
}

describe('DiscordToolbox list_channels', () => {
  test('lists visible text, announcement, and forum channels sorted by category/position with allowlist status', async () => {
    const catGeneral = makeGuildChannel({
      id: 'cat-1',
      name: 'General',
      type: ChannelType.GuildCategory,
      rawPosition: 0,
    })
    const catDev = makeGuildChannel({
      id: 'cat-2',
      name: 'Development',
      type: ChannelType.GuildCategory,
      rawPosition: 1,
    })
    const chAnnouncements = makeGuildChannel({
      id: 'ch-ann',
      name: 'announcements',
      type: ChannelType.GuildAnnouncement,
      parentId: null,
      rawPosition: 0,
      canView: true,
    })
    const chGeneral = makeGuildChannel({
      id: 'ch-gen',
      name: 'general',
      type: ChannelType.GuildText,
      parentId: 'cat-1',
      rawPosition: 0,
      canView: true,
    })
    const chBeta = makeGuildChannel({
      id: 'ch-beta',
      name: 'beta-feedback',
      type: ChannelType.GuildText,
      parentId: 'cat-2',
      rawPosition: 0,
      canView: true,
    })
    const chDev = makeGuildChannel({
      id: 'ch-dev',
      name: 'dev-chat',
      type: ChannelType.GuildText,
      parentId: 'cat-2',
      rawPosition: 1,
      canView: true,
    })
    const chForum = makeGuildChannel({
      id: 'ch-forum',
      name: 'bug-reports',
      type: ChannelType.GuildForum,
      parentId: 'cat-2',
      rawPosition: 2,
      canView: true,
    })
    const chHidden = makeGuildChannel({
      id: 'ch-secret',
      name: 'secret-mods',
      type: ChannelType.GuildText,
      parentId: 'cat-2',
      rawPosition: 3,
      canView: false,
    })
    const chVoice = makeGuildChannel({
      id: 'ch-voice',
      name: 'standup',
      type: ChannelType.GuildVoice,
      parentId: 'cat-2',
      rawPosition: 4,
      canView: true,
    })

    const guild = makeMockGuild('guild-1', 'Airborne', [
      chForum,
      chVoice,
      catDev,
      chDev,
      chHidden,
      chGeneral,
      chBeta,
      catGeneral,
      chAnnouncements,
    ])

    const toolbox = setupToolbox({
      channels: new Map<string, unknown>([
        ['ch-gen', chGeneral],
        ['ch-beta', chBeta],
        ['ch-dev', chDev],
      ]),
      groups: {
        'ch-gen': { requireMention: true, allowFrom: ['user-1'] },
        'ch-beta': { requireMention: false, allowFrom: ['user-1'], responseMode: 'dynamic' },
        'ch-dev': { requireMention: false, allowFrom: ['user-1'] },
      },
    })

    const res = await toolbox.callTool('list_channels', { chat_id: 'ch-beta' })
    expect(res.isError).toBeUndefined()
    const text = res.content[0]?.text ?? ''
    expect(text).toBe(
      [
        'Server: Airborne (guild_id: guild-1)',
        '- #announcements (id: ch-ann, type: announcement, not allowlisted)',
        '- #general (id: ch-gen, type: text, category: General, allowlisted: mention)',
        '- #beta-feedback (id: ch-beta, type: text, category: Development, allowlisted: dynamic)',
        '- #dev-chat (id: ch-dev, type: text, category: Development, allowlisted: always)',
        '- #bug-reports (id: ch-forum, type: forum, category: Development, not allowlisted)',
      ].join('\n'),
    )
    expect(text).not.toContain('secret-mods')
    expect(text).not.toContain('standup')
    expect(guild.id).toBe('guild-1')
  })

  test('works when chat_id is a thread inside an allowlisted parent channel', async () => {
    const chBeta = makeGuildChannel({
      id: 'ch-beta',
      name: 'beta-feedback',
      type: ChannelType.GuildText,
      canView: true,
    })
    const chOther = makeGuildChannel({
      id: 'ch-other',
      name: 'release-notes',
      type: ChannelType.GuildAnnouncement,
      canView: true,
    })
    const guild = makeMockGuild('guild-1', 'Airborne', [chBeta, chOther])
    const thread = {
      id: 'thread-1',
      parentId: 'ch-beta',
      type: ChannelType.PublicThread,
      guild,
      isTextBased: () => true,
      isThread: () => true,
    }

    const toolbox = setupToolbox({
      channels: new Map<string, unknown>([
        ['ch-beta', chBeta],
        ['thread-1', thread],
      ]),
      groups: {
        'ch-beta': { requireMention: false, allowFrom: ['user-1'], responseMode: 'dynamic' },
      },
    })

    const res = await toolbox.callTool('list_channels', { chat_id: 'thread-1' })
    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain('#beta-feedback (id: ch-beta, type: text, allowlisted: dynamic)')
    expect(res.content[0]?.text).toContain('#release-notes (id: ch-other, type: announcement, not allowlisted)')
  })

  test('supports omitted chat_id/guild_id, guild_id scoping, and DM chat_id across allowlisted servers', async () => {
    const g1Ch = makeGuildChannel({
      id: 'g1-ch1',
      name: 'alpha-general',
      type: ChannelType.GuildText,
      canView: true,
    })
    const g2Ch = makeGuildChannel({
      id: 'g2-ch1',
      name: 'beta-general',
      type: ChannelType.GuildText,
      canView: true,
    })
    const g3Ch = makeGuildChannel({
      id: 'g3-ch1',
      name: 'unallowed-server-ch',
      type: ChannelType.GuildText,
      canView: true,
    })
    makeMockGuild('guild-1', 'Alpha Server', [g1Ch])
    makeMockGuild('guild-2', 'Beta Server', [g2Ch])
    makeMockGuild('guild-3', 'Gamma Server', [g3Ch])

    const dmChannel = {
      id: 'dm-1',
      type: ChannelType.DM,
      recipientId: 'user-1',
      isTextBased: () => true,
      isThread: () => false,
    }

    const toolbox = setupToolbox({
      channels: new Map<string, unknown>([
        ['g1-ch1', g1Ch],
        ['g2-ch1', g2Ch],
        ['g3-ch1', g3Ch],
        ['dm-1', dmChannel],
      ]),
      groups: {
        'g1-ch1': { requireMention: true, allowFrom: ['user-1'] },
        'g2-ch1': { requireMention: false, allowFrom: ['user-1'] },
      },
      allowFrom: ['user-1'],
    })

    // No arguments lists all servers with an opted-in channel (excludes guild-3)
    const allRes = await toolbox.callTool('list_channels', {})
    expect(allRes.isError).toBeUndefined()
    expect(allRes.content[0]?.text).toContain('Server: Alpha Server (guild_id: guild-1)')
    expect(allRes.content[0]?.text).toContain('Server: Beta Server (guild_id: guild-2)')
    expect(allRes.content[0]?.text).not.toContain('Gamma Server')

    // guild_id narrows to a specific allowlisted server
    const g2Res = await toolbox.callTool('list_channels', { guild_id: 'guild-2' })
    expect(g2Res.isError).toBeUndefined()
    expect(g2Res.content[0]?.text).toContain('#beta-general')
    expect(g2Res.content[0]?.text).not.toContain('#alpha-general')

    // DM chat_id lists all allowlisted servers (and supports guild_id narrowing)
    const dmRes = await toolbox.callTool('list_channels', { chat_id: 'dm-1', guild_id: 'guild-1' })
    expect(dmRes.isError).toBeUndefined()
    expect(dmRes.content[0]?.text).toContain('#alpha-general')
    expect(dmRes.content[0]?.text).not.toContain('#beta-general')

    // Rejects a guild_id that has no allowlisted channels
    const unallowedGuildRes = await toolbox.callTool('list_channels', { guild_id: 'guild-3' })
    expect(unallowedGuildRes.isError).toBe(true)
    expect(unallowedGuildRes.content[0]?.text).toContain('has no allowlisted channels')
  })

  test('supports query (name, #prefix, category, ID) and allowlisted_only filters', async () => {
    const catOps = makeGuildChannel({
      id: 'cat-ops',
      name: 'Operations',
      type: ChannelType.GuildCategory,
      rawPosition: 0,
    })
    const chAlerts = makeGuildChannel({
      id: '1555000111',
      name: 'deploy-alerts',
      type: ChannelType.GuildText,
      parentId: 'cat-ops',
      rawPosition: 0,
      canView: true,
    })
    const chFeedback = makeGuildChannel({
      id: '1555000222',
      name: 'beta-feedback',
      type: ChannelType.GuildText,
      parentId: null,
      rawPosition: 0,
      canView: true,
    })
    makeMockGuild('guild-1', 'Airborne', [catOps, chAlerts, chFeedback])

    const toolbox = setupToolbox({
      channels: new Map<string, unknown>([['1555000222', chFeedback]]),
      groups: {
        '1555000222': { requireMention: false, allowFrom: ['user-1'], responseMode: 'dynamic' },
      },
    })

    // Query with leading '#'
    const hashRes = await toolbox.callTool('list_channels', { query: '#BETA' })
    expect(hashRes.isError).toBeUndefined()
    expect(hashRes.content[0]?.text).toContain('#beta-feedback')
    expect(hashRes.content[0]?.text).not.toContain('#deploy-alerts')

    // Query by category name
    const catRes = await toolbox.callTool('list_channels', { query: 'operations' })
    expect(catRes.isError).toBeUndefined()
    expect(catRes.content[0]?.text).toContain('#deploy-alerts')
    expect(catRes.content[0]?.text).not.toContain('#beta-feedback')

    // Query by exact channel ID
    const idRes = await toolbox.callTool('list_channels', { query: '1555000111' })
    expect(idRes.isError).toBeUndefined()
    expect(idRes.content[0]?.text).toContain('#deploy-alerts')

    // allowlisted_only filters out non-allowlisted channels
    const allowRes = await toolbox.callTool('list_channels', { allowlisted_only: true })
    expect(allowRes.isError).toBeUndefined()
    expect(allowRes.content[0]?.text).toContain('#beta-feedback')
    expect(allowRes.content[0]?.text).not.toContain('#deploy-alerts')

    // No match message
    const emptyRes = await toolbox.callTool('list_channels', { query: 'nonexistent' })
    expect(emptyRes.isError).toBeUndefined()
    expect(emptyRes.content[0]?.text).toBe('(no channels match "nonexistent")')
  })

  test('enforces access controls: disabled policy, non-allowlisted chat_id, mismatched guild_id, and empty groups', async () => {
    const ch = makeGuildChannel({
      id: 'ch-1',
      name: 'general',
      type: ChannelType.GuildText,
      canView: true,
    })
    makeMockGuild('guild-1', 'Airborne', [ch])

    // Disabled policy
    const disabledToolbox = setupToolbox({
      channels: new Map([['ch-1', ch]]),
      groups: { 'ch-1': { requireMention: true, allowFrom: ['user-1'] } },
      dmPolicy: 'disabled',
    })
    const disabledRes = await disabledToolbox.callTool('list_channels', {})
    expect(disabledRes.isError).toBe(true)
    expect(disabledRes.content[0]?.text).toContain('disabled')

    // Non-allowlisted chat_id
    const emptyGroupsToolbox = setupToolbox({
      channels: new Map([['ch-1', ch]]),
      groups: {},
    })
    const unallowedChatRes = await emptyGroupsToolbox.callTool('list_channels', { chat_id: 'ch-1' })
    expect(unallowedChatRes.isError).toBe(true)
    expect(unallowedChatRes.content[0]?.text).toContain('not allowlisted')

    // No groups configured + no arguments returns clean empty notice
    const noGuildsRes = await emptyGroupsToolbox.callTool('list_channels', {})
    expect(noGuildsRes.isError).toBeUndefined()
    expect(noGuildsRes.content[0]?.text).toBe('(no servers with allowlisted channels found)')

    // Mismatched chat_id and guild_id
    const toolbox = setupToolbox({
      channels: new Map([['ch-1', ch]]),
      groups: { 'ch-1': { requireMention: true, allowFrom: ['user-1'] } },
    })
    const mismatchRes = await toolbox.callTool('list_channels', {
      chat_id: 'ch-1',
      guild_id: 'guild-other',
    })
    expect(mismatchRes.isError).toBe(true)
    expect(mismatchRes.content[0]?.text).toContain('belongs to server guild-1, not guild-other')
  })

  test('handles partial guild fetch errors, total failures, and 200-channel cap', async () => {
    const g1Ch = makeGuildChannel({
      id: 'g1-ch1',
      name: 'ok-channel',
      type: ChannelType.GuildText,
      canView: true,
    })
    const g2Ch = makeGuildChannel({
      id: 'g2-ch1',
      name: 'broken-channel',
      type: ChannelType.GuildText,
      canView: true,
    })
    makeMockGuild('guild-1', 'Good Server', [g1Ch])
    makeMockGuild('guild-2', 'Bad Server', [g2Ch], {
      fetchError: new Error('Missing Access'),
    })

    const partialToolbox = setupToolbox({
      channels: new Map<string, unknown>([
        ['g1-ch1', g1Ch],
        ['g2-ch1', g2Ch],
      ]),
      groups: {
        'g1-ch1': { requireMention: true, allowFrom: ['user-1'] },
        'g2-ch1': { requireMention: true, allowFrom: ['user-1'] },
      },
    })

    const partialRes = await partialToolbox.callTool('list_channels', {})
    expect(partialRes.isError).toBeUndefined()
    expect(partialRes.content[0]?.text).toContain('#ok-channel')
    expect(partialRes.content[0]?.text).toContain('partial list')
    expect(partialRes.content[0]?.text).toContain('guild-2')

    const totalFailRes = await partialToolbox.callTool('list_channels', { guild_id: 'guild-2' })
    expect(totalFailRes.isError).toBe(true)
    expect(totalFailRes.content[0]?.text).toContain('could not fetch channels of server guild-2')

    // 200-channel truncation cap
    const manyChannels = Array.from({ length: 205 }, (_, i) =>
      makeGuildChannel({
        id: `ch-${String(i).padStart(3, '0')}`,
        name: `chan-${String(i).padStart(3, '0')}`,
        type: ChannelType.GuildText,
        rawPosition: i,
        canView: true,
      }),
    )
    makeMockGuild('guild-big', 'Big Server', manyChannels)
    const bigToolbox = setupToolbox({
      channels: new Map<string, unknown>([['ch-000', manyChannels[0]]]),
      groups: { 'ch-000': { requireMention: false, allowFrom: ['user-1'] } },
    })

    const bigRes = await bigToolbox.callTool('list_channels', {})
    expect(bigRes.isError).toBeUndefined()
    const bigText = bigRes.content[0]?.text ?? ''
    expect(bigText).toContain('#chan-000')
    expect(bigText).toContain('#chan-199')
    expect(bigText).not.toContain('#chan-200')
    expect(bigText).toContain('(showing 200 of 205 — pass query to narrow)')
  })
})
