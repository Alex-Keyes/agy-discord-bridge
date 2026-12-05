import {
  ChannelType,
  PermissionFlagsBits,
  type Attachment,
  type Client,
  type Emoji,
  type Guild,
  type TextBasedChannel,
} from 'discord.js'
import { mkdirSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { chunkText } from './chunk.ts'
import { formatMarkdownTables } from './markdown-table.ts'
import {
  type AccessStore,
  type GroupPolicy,
  MAX_ATTACHMENT_BYTES,
  MAX_CHUNK_LIMIT,
  assertSendable,
  getStatePaths,
  safeAttachmentName,
} from './config.ts'

const MAX_EMOJIS_LISTED = 200
const MAX_CHANNELS_LISTED = 200
const RECENT_SENT_CAP = 200
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const LISTABLE_CHANNEL_TYPES = new Map<ChannelType, string>([
  [ChannelType.GuildText, 'text'],
  [ChannelType.GuildAnnouncement, 'announcement'],
  [ChannelType.GuildForum, 'forum'],
])

function formatGroupAllowlistStatus(policy: GroupPolicy | undefined): string {
  if (!policy) return 'not allowlisted'
  if (policy.responseMode === 'dynamic') return 'allowlisted: dynamic'
  return policy.requireMention ? 'allowlisted: mention' : 'allowlisted: always'
}

export type ToolCaller =
  | { kind: 'coordinator' }
  | { kind: 'subagent'; subagentId: string }

export interface SubagentSpawnRequest {
  chatId: string
  task: string
  role?: string
  replyTo?: string
  threadId?: string
  model?: string
  effort?: string
  cwd?: string
}

export interface SubagentSpawnResult {
  id: string
  role: string
  status: 'running' | 'queued'
  queuePosition?: number
  threadId?: string
}

export interface SubagentToolHandler {
  spawn(req: SubagentSpawnRequest): SubagentSpawnResult
  list(chatId?: string): string
  cancel(subagentId: string): { cancelled: boolean; message: string }
}

export interface PrWatchToolHandler {
  trackFromUrl(
    threadId: string,
    prUrl: string,
    options?: { parentChannelId?: string | null; source?: 'auto' | 'explicit' },
  ): { tracked: boolean; message: string }
  untrack(threadId: string, prUrl?: string): { removed: number; message: string }
  list(threadId?: string): string
}

export interface ArchiveThreadOptions {
  message?: string
  locked?: boolean
  reason?: string
  /** If true and the thread is already archived, skip sending message or editing. */
  skipIfArchived?: boolean
  caller?: ToolCaller
}

export interface ArchiveThreadResult {
  threadId: string
  alreadyArchived: boolean
  locked: boolean
  sentMessageIds: string[]
}

export interface DiscordToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const DISCORD_TOOL_DEFINITIONS: DiscordToolDefinition[] = [
  {
    name: 'reply',
    description:
      'Reply on Discord. Pass chat_id from the inbound <channel> block. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or other files.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        text: { type: 'string' },
        reply_to: {
          type: 'string',
          description:
            'Message ID to thread under. Use message_id from the inbound <channel> block, or an id from fetch_messages.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Absolute file paths to attach (images, logs, etc). Max 10 files, 25MB each.',
        },
      },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'react',
    description:
      'Add an emoji reaction to a Discord message. Unicode emoji work directly; custom emoji need the <:name:id> form from list_emojis.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
        emoji: { type: 'string' },
      },
      required: ['chat_id', 'message_id', 'emoji'],
    },
  },
  {
    name: 'list_emojis',
    description:
      "List the custom emoji the bot can use in a chat, ready to paste into react or reply (<:name:id>, or <a:name:id> when animated). A server channel lists that server's emoji; a DM lists those of servers with an opted-in channel. The bot application's own emoji are always included. Unicode emoji aren't listed.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        query: {
          type: 'string',
          description: 'Only emoji whose name contains this text (case-insensitive).',
        },
      },
      required: ['chat_id'],
    },
  },
  {
    name: 'list_channels',
    description:
      'List visible text, announcement, and forum channels in a server with their IDs, #names, types, categories, and allowlist status. Pass chat_id (a server channel, thread, or DM) or guild_id; if both are omitted, lists channels across all servers that have an allowlisted channel.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description:
            'Optional allowlisted channel, thread, or DM ID. A server channel/thread scopes to that server; a DM lists servers with an opted-in channel.',
        },
        guild_id: {
          type: 'string',
          description:
            'Optional Discord server (guild) ID to narrow results to a specific allowlisted server.',
        },
        query: {
          type: 'string',
          description:
            'Only channels whose name, category name, or ID matches this text (case-insensitive).',
        },
        allowlisted_only: {
          type: 'boolean',
          description:
            'If true, only include channels opted into the bridge allowlist (default: false).',
        },
      },
    },
  },
  {
    name: 'edit_message',
    description:
      "Edit a message the bot previously sent. Useful for interim progress updates. Edits don't trigger push notifications — send a new reply when a long task completes so the user's device pings.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['chat_id', 'message_id', 'text'],
    },
  },
  {
    name: 'download_attachment',
    description:
      'Download attachments from a specific Discord message to the local inbox. Use after seeing attachment_count on an inbound message or +Natt in fetch_messages. Returns local file paths ready to read.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
      },
      required: ['chat_id', 'message_id'],
    },
  },
  {
    name: 'fetch_messages',
    description:
      "Fetch recent messages from a Discord channel. Returns oldest-first with message IDs. Discord's search API isn't exposed to bots, so this is the only way to look back.",
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        limit: {
          type: 'number',
          description: 'Max messages (default 20, Discord caps at 100).',
        },
      },
      required: ['channel'],
    },
  },
  {
    name: 'create_thread',
    description:
      "Start a public thread in a server text or announcement channel. Use when someone asks for a thread, or to move a long side topic out of the channel. Returns the thread ID — post in it with reply, passing that ID as chat_id. @mention someone in the thread (<@user_id>) to add them to it. The parent channel's access rules, including its mention requirement, apply inside the thread.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The parent channel.' },
        name: { type: 'string', description: 'Thread title, 1-100 characters.' },
        message_id: {
          type: 'string',
          description:
            'Message in the parent channel to start the thread from, usually the one you are answering. Prefer this; omit it only for a standalone thread.',
        },
      },
      required: ['chat_id', 'name'],
    },
  },
  {
    name: 'archive_thread',
    description:
      'Archive (and optionally lock) a Discord thread. Pass thread_id (or chat_id). Optionally include a final message to post right before archiving. Use this when merging a PR or wrapping up a thread.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: {
          type: 'string',
          description: 'Discord thread ID to archive. Alias: chat_id.',
        },
        chat_id: {
          type: 'string',
          description: 'Discord thread ID to archive (alias for thread_id).',
        },
        message: {
          type: 'string',
          description: 'Optional final message to post in the thread right before archiving.',
        },
        locked: {
          type: 'boolean',
          description: 'Also lock the thread so only moderators can unarchive it (default: false).',
        },
        reason: {
          type: 'string',
          description: 'Optional Discord audit log reason.',
        },
      },
    },
  },
  {
    name: 'watch_pr',
    description:
      'Explicitly link a Discord thread to a GitHub PR URL so the bridge automatically posts a notice and archives the thread once the PR merges. (PR URLs posted in threads are also detected automatically.) Pass unwatch=true to stop watching a PR or thread.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: {
          type: 'string',
          description: 'Discord thread ID to watch or unwatch. Alias: chat_id.',
        },
        chat_id: {
          type: 'string',
          description: 'Discord thread ID (alias for thread_id).',
        },
        pr_url: {
          type: 'string',
          description:
            'GitHub PR URL (e.g. https://github.com/owner/repo/pull/123). Required when watching; optional when unwatching to remove all watches for the thread.',
        },
        unwatch: {
          type: 'boolean',
          description:
            'Set true to stop watching the specified PR (or all PRs for this thread if pr_url is omitted).',
        },
      },
    },
  },
]

export const SUBAGENT_TOOL_DEFINITIONS: DiscordToolDefinition[] = [
  {
    name: 'spawn_subagent',
    description:
      'Spawn an asynchronous background worker subagent (an independent parallel agy process) for heavy or multi-step work so you can reply immediately and keep this Discord channel unblocked. Returns right away with a subagent_id; the worker posts its final answer directly to chat_id (threading under reply_to if provided) when done. Fan out multiple spawn_subagent calls in one turn for independent parallel tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description: 'Allowlisted Discord channel/DM/thread ID where the subagent will deliver its result.',
        },
        task: {
          type: 'string',
          description:
            'Self-contained, actionable task instructions including all relevant user context, file paths, and constraints.',
        },
        role: {
          type: 'string',
          description: 'Short 2-4 word role title (e.g. "Codebase Researcher", "Bug Fixer", "Test Runner").',
        },
        reply_to: {
          type: 'string',
          description:
            'Discord message_id to thread the subagent result under (use message_id from the inbound <channel> tag).',
        },
        model: {
          type: 'string',
          description: 'Optional agy model override for this subagent.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Optional reasoning effort override for this subagent.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory override (defaults to this channel session CWD).',
        },
        thread: {
          type: 'boolean',
          description:
            'Whether to create a dedicated Discord thread for this subagent in guild channels (defaults to bridge AGY_SUBAGENT_THREADS setting).',
        },
      },
      required: ['chat_id', 'task'],
    },
  },
  {
    name: 'list_subagents',
    description:
      'List active, queued, and recently completed background subagents. Optionally filter by chat_id.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description: 'Optional Discord channel/DM/thread ID to filter by.',
        },
      },
    },
  },
  {
    name: 'cancel_subagent',
    description: 'Cancel a running or queued background subagent by its subagent_id (e.g. sa-a1b2c3).',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'ID of the subagent to cancel.',
        },
      },
      required: ['subagent_id'],
    },
  },
]

export class DiscordToolbox {
  readonly recentSentIds = new Set<string>()
  readonly dmChannelUsers = new Map<string, string>()

  private readonly client: Client
  private readonly accessStore: AccessStore
  private readonly onReplySent?: (
    chatId: string,
    parentChannelId: string | null | undefined,
    caller: ToolCaller,
    text?: string,
  ) => void
  private readonly subagentThreadMode: 'auto' | 'off'
  private readonly onThreadMessage?: (
    threadId: string,
    parentChannelId: string | null | undefined,
    text: string,
  ) => void
  private readonly onThreadArchived?: (threadId: string) => void
  private subagentHandler: SubagentToolHandler | null = null
  private prWatchHandler: PrWatchToolHandler | null = null

  constructor(
    client: Client,
    accessStore: AccessStore,
    onReplySent?: (
      chatId: string,
      parentChannelId: string | null | undefined,
      caller: ToolCaller,
      text?: string,
    ) => void,
    options?: {
      subagentThreadMode?: 'auto' | 'off'
      onThreadMessage?: (
        threadId: string,
        parentChannelId: string | null | undefined,
        text: string,
      ) => void
      onThreadArchived?: (threadId: string) => void
    },
  ) {
    this.client = client
    this.accessStore = accessStore
    this.onReplySent = onReplySent
    this.subagentThreadMode = options?.subagentThreadMode ?? 'off'
    this.onThreadMessage = options?.onThreadMessage
    this.onThreadArchived = options?.onThreadArchived
  }

  setSubagentHandler(handler: SubagentToolHandler | null): void {
    this.subagentHandler = handler
  }

  setPrWatchHandler(handler: PrWatchToolHandler | null): void {
    this.prWatchHandler = handler
  }

  noteSent(id: string): void {
    this.recentSentIds.add(id)
    if (this.recentSentIds.size > RECENT_SENT_CAP) {
      const oldest = this.recentSentIds.values().next().value
      if (oldest) this.recentSentIds.delete(oldest)
    }
  }

  noteDmChannel(chatId: string, userId: string): void {
    this.dmChannelUsers.set(chatId, userId)
  }

  async fetchTextChannel(id: string): Promise<TextBasedChannel> {
    const ch = await this.client.channels.fetch(id)
    if (!ch || !ch.isTextBased()) {
      throw new Error(`channel ${id} not found or not text-based`)
    }
    return ch
  }

  /**
   * Outbound gate: tools can only target chats the inbound gate would accept.
   */
  async fetchAllowedChannel(id: string): Promise<TextBasedChannel> {
    const ch = await this.fetchTextChannel(id)
    const access = this.accessStore.load()
    if (access.dmPolicy === 'disabled') {
      throw new Error('Discord access is currently disabled')
    }
    if (ch.type === ChannelType.DM) {
      const userId = ch.recipientId ?? this.dmChannelUsers.get(id)
      if (userId && access.allowFrom.includes(userId)) return ch
    } else {
      const key = ch.isThread() ? (ch.parentId ?? ch.id) : ch.id
      if (key in access.groups) return ch
    }
    throw new Error(`channel ${id} is not allowlisted — add via bun run access or /discord:access`)
  }

  async downloadAttachment(att: Attachment): Promise<string> {
    if (att.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`,
      )
    }
    const res = await fetch(att.url)
    if (!res.ok) {
      throw new Error(`failed to fetch attachment (${res.status})`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    const name = att.name ?? att.id
    const rawExt = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : 'bin'
    const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
    const { inboxDir } = getStatePaths(this.accessStore.stateDir)
    mkdirSync(inboxDir, { recursive: true })
    const outPath = join(inboxDir, `${Date.now()}-${att.id}.${ext}`)
    writeFileSync(outPath, buf)
    return outPath
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    caller: ToolCaller = { kind: 'coordinator' },
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    try {
      switch (name) {
        case 'reply':
          return await this.toolReply(args, caller)
        case 'fetch_messages':
          return await this.toolFetchMessages(args)
        case 'react':
          return await this.toolReact(args)
        case 'list_emojis':
          return await this.toolListEmojis(args)
        case 'list_channels':
          return await this.toolListChannels(args)
        case 'edit_message':
          return await this.toolEditMessage(args)
        case 'download_attachment':
          return await this.toolDownloadAttachment(args)
        case 'create_thread':
          return await this.toolCreateThread(args)
        case 'archive_thread':
          return await this.toolArchiveThread(args, caller)
        case 'watch_pr':
          return await this.toolWatchPr(args)
        case 'spawn_subagent':
        case 'list_subagents':
        case 'cancel_subagent':
          if (caller.kind === 'subagent') {
            return {
              content: [{ type: 'text', text: `${name} is only available to the coordinator session` }],
              isError: true,
            }
          }
          if (!this.subagentHandler) {
            return {
              content: [{ type: 'text', text: 'subagents are disabled on this bridge' }],
              isError: true,
            }
          }
          if (name === 'spawn_subagent') return await this.toolSpawnSubagent(args)
          if (name === 'list_subagents') return this.toolListSubagents(args)
          return this.toolCancelSubagent(args)
        default:
          return {
            content: [{ type: 'text', text: `unknown tool: ${name}` }],
            isError: true,
          }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        content: [{ type: 'text', text: `${name} failed: ${msg}` }],
        isError: true,
      }
    }
  }

  private async maybeCreateSubagentThread(
    ch: TextBasedChannel,
    role: string,
    replyTo?: string,
    requested?: boolean,
  ): Promise<string | undefined> {
    const shouldThread =
      typeof requested === 'boolean' ? requested : this.subagentThreadMode === 'auto'
    if (!shouldThread) return undefined
    if (ch.isThread()) return undefined
    if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) {
      return undefined
    }

    const threadName = `🤖 ${role}`.slice(0, 100)
    try {
      const thread = await ch.threads.create({
        name: threadName,
        ...(replyTo ? { startMessage: replyTo } : {}),
      })
      return thread.id
    } catch (err) {
      const code = (err as { code?: unknown }).code
      // Error 160004: the trigger message already has a thread (e.g. parallel fan-out of 2+ workers).
      // Fall back to a standalone public thread so every parallel worker gets its own clean thread.
      if (code === 160004 && replyTo) {
        try {
          const standalone = await ch.threads.create({ name: threadName })
          return standalone.id
        } catch {
          return undefined
        }
      }
      return undefined
    }
  }

  private async toolSpawnSubagent(args: Record<string, unknown>) {
    const chat_id = String(args.chat_id ?? '').trim()
    const task = String(args.task ?? '').trim()
    if (!chat_id) throw new Error('chat_id is required')
    if (!task) throw new Error('task is required')

    // Enforce the same outbound allowlist gate as reply/react.
    const ch = await this.fetchAllowedChannel(chat_id)

    const effort = args.effort ? String(args.effort).trim() : undefined
    if (effort && !VALID_EFFORTS.has(effort)) {
      throw new Error(`invalid effort "${effort}" (expected one of: low, medium, high, xhigh, max)`)
    }

    const role = args.role ? String(args.role).trim() : undefined
    const replyTo = args.reply_to ? String(args.reply_to).trim() : undefined
    const requestedThread = typeof args.thread === 'boolean' ? args.thread : undefined
    const threadId = await this.maybeCreateSubagentThread(
      ch,
      role || 'Worker',
      replyTo,
      requestedThread,
    )

    const res = this.subagentHandler!.spawn({
      chatId: chat_id,
      task,
      role,
      replyTo,
      threadId,
      model: args.model ? String(args.model).trim() : undefined,
      effort,
      cwd: args.cwd ? String(args.cwd).trim() : undefined,
    })

    if (res.threadId) {
      this.onThreadMessage?.(res.threadId, ch.id, task)
    } else if (ch.isThread()) {
      this.onThreadMessage?.(ch.id, ch.parentId, task)
    }

    const stateNote =
      res.status === 'queued'
        ? `queued (position ${res.queuePosition ?? 1})`
        : 'running'
    const destNote = res.threadId
      ? `thread <#${res.threadId}> (chat ${chat_id})`
      : `chat ${chat_id}`
    return {
      content: [
        {
          type: 'text' as const,
          text: `spawned subagent ${res.id} (role: ${res.role}, status: ${stateNote}${res.threadId ? `, thread_id: ${res.threadId}` : ''}). It will deliver its result directly to ${destNote} when done.`,
        },
      ],
    }
  }

  private toolListSubagents(args: Record<string, unknown>) {
    const chatId = args.chat_id ? String(args.chat_id).trim() : undefined
    return {
      content: [{ type: 'text' as const, text: this.subagentHandler!.list(chatId) }],
    }
  }

  private toolCancelSubagent(args: Record<string, unknown>) {
    const subagentId = String(args.subagent_id ?? '').trim()
    if (!subagentId) throw new Error('subagent_id is required')
    const res = this.subagentHandler!.cancel(subagentId)
    return {
      content: [{ type: 'text' as const, text: res.message }],
      ...(res.cancelled ? {} : { isError: true }),
    }
  }

  private async toolReply(args: Record<string, unknown>, caller: ToolCaller) {
    const chat_id = String(args.chat_id ?? '')
    const text = String(args.text ?? '')
    const reply_to = args.reply_to ? String(args.reply_to) : undefined
    const files = Array.isArray(args.files) ? args.files.map(String) : []

    const ch = await this.fetchAllowedChannel(chat_id)
    if (!('send' in ch) || typeof ch.send !== 'function') {
      throw new Error('channel is not sendable')
    }

    if (files.length > 10) {
      throw new Error('Discord allows max 10 attachments per message')
    }
    for (const f of files) {
      assertSendable(f, this.accessStore.stateDir)
      const st = statSync(f)
      if (st.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`,
        )
      }
    }

    const access = this.accessStore.load()
    const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
    const mode = access.chunkMode ?? 'newline'
    const replyMode = access.replyToMode ?? 'first'
    const formattedText = formatMarkdownTables(text)
    const chunks = chunkText(formattedText, limit, mode)
    const sentIds: string[] = []

    try {
      for (let i = 0; i < chunks.length; i++) {
        const shouldReplyTo =
          reply_to != null &&
          replyMode !== 'off' &&
          (replyMode === 'all' || i === 0)
        const sent = await ch.send({
          content: chunks[i]!,
          ...(i === 0 && files.length > 0 ? { files } : {}),
          ...(shouldReplyTo
            ? { reply: { messageReference: reply_to, failIfNotExists: false } }
            : {}),
        })
        this.noteSent(sent.id)
        sentIds.push(sent.id)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${msg}`)
    }

    const parentId = ch.isThread() ? ch.parentId : null
    if (ch.isThread()) {
      this.onThreadMessage?.(ch.id, parentId, text)
    }
    this.onReplySent?.(ch.id, parentId, caller, text)

    const summary =
      sentIds.length === 1
        ? `sent (id: ${sentIds[0]})`
        : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`
    return { content: [{ type: 'text' as const, text: summary }] }
  }

  private async toolFetchMessages(args: Record<string, unknown>) {
    const ch = await this.fetchAllowedChannel(String(args.channel ?? ''))
    const rawLimit = typeof args.limit === 'number' ? args.limit : 20
    const limit = Math.max(1, Math.min(rawLimit, 100))
    const msgs = await ch.messages.fetch({ limit })
    const me = this.client.user?.id
    const arr = [...msgs.values()].reverse()
    const out =
      arr.length === 0
        ? '(no messages)'
        : arr
            .map(m => {
              const who = m.author.id === me ? 'me' : m.author.username
              const atts = m.attachments.size > 0 ? ` +${m.attachments.size}att` : ''
              const text = m.content.replace(/[\r\n]+/g, ' ⏎ ')
              return `[${m.createdAt.toISOString()}] ${who}: ${text}  (id: ${m.id}${atts})`
            })
            .join('\n')
    return { content: [{ type: 'text' as const, text: out }] }
  }

  private async toolReact(args: Record<string, unknown>) {
    const ch = await this.fetchAllowedChannel(String(args.chat_id ?? ''))
    const msg = await ch.messages.fetch(String(args.message_id ?? ''))
    await msg.react(String(args.emoji ?? ''))
    return { content: [{ type: 'text' as const, text: 'reacted' }] }
  }

  private async toolListEmojis(args: Record<string, unknown>) {
    const ch = await this.fetchAllowedChannel(String(args.chat_id ?? ''))
    const channels =
      ch.type === ChannelType.DM
        ? await Promise.all(
            Object.keys(this.accessStore.load().groups).map(id =>
              this.client.channels.fetch(id).catch(() => null),
            ),
          )
        : [ch]
    const guilds = new Set(channels.flatMap(c => (c && 'guild' in c && c.guild ? [c.guild] : [])))

    const emojis: Emoji[] = []
    const failed: string[] = []
    for (const guild of guilds) {
      try {
        const myRoles = guild.members.me?.roles.cache
        for (const e of (await guild.emojis.fetch()).values()) {
          if (e.available === false) continue
          if (e.roles.cache.size > 0 && !e.roles.cache.some(r => myRoles?.has(r.id) ?? false)) {
            continue
          }
          emojis.push(e)
        }
      } catch (err) {
        failed.push(`server ${guild.id} (${(err as Error).message})`)
      }
    }
    try {
      if (!this.client.application) throw new Error('bot not connected yet')
      emojis.push(...(await this.client.application.emojis.fetch()).values())
    } catch (err) {
      failed.push(`the application (${(err as Error).message})`)
    }
    if (failed.length === guilds.size + 1) {
      throw new Error(`could not fetch emoji of ${failed.join(', ')}`)
    }

    const query = String(args.query ?? '').replaceAll(':', '').toLowerCase()
    const matches = emojis.filter(e => e.name?.toLowerCase().includes(query))
    const lines = matches
      .slice(0, MAX_EMOJIS_LISTED)
      .map(e => `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`)
    if (matches.length === 0) {
      lines.push(query ? `(no custom emoji match "${query}")` : '(no custom emoji found)')
    }
    if (matches.length > MAX_EMOJIS_LISTED) {
      lines.push(`(showing ${MAX_EMOJIS_LISTED} of ${matches.length} — pass query to narrow)`)
    }
    if (failed.length > 0) {
      lines.push(`(partial list — could not fetch emoji of ${failed.join(', ')})`)
    }
    return { content: [{ type: 'text' as const, text: lines.join('\n') }] }
  }

  private async resolveAllowedGuilds(groupChannelIds: string[]): Promise<Guild[]> {
    const channels = await Promise.all(
      groupChannelIds.map(id => this.client.channels.fetch(id).catch(() => null)),
    )
    const byId = new Map<string, Guild>()
    for (const c of channels) {
      if (c && 'guild' in c && c.guild) {
        byId.set(c.guild.id, c.guild)
      }
    }
    return [...byId.values()].sort(
      (a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.id.localeCompare(b.id),
    )
  }

  private async toolListChannels(args: Record<string, unknown>) {
    const access = this.accessStore.load()
    if (access.dmPolicy === 'disabled') {
      throw new Error('Discord access is currently disabled')
    }

    const chatId = args.chat_id != null ? String(args.chat_id).trim() : ''
    const guildId = args.guild_id != null ? String(args.guild_id).trim() : ''
    const query =
      args.query != null ? String(args.query).trim().replace(/^#/, '').toLowerCase() : ''
    const allowlistedOnly = args.allowlisted_only === true

    let targetGuilds: Guild[]
    if (chatId) {
      const ch = await this.fetchAllowedChannel(chatId)
      if (ch.type === ChannelType.DM) {
        const allowed = await this.resolveAllowedGuilds(Object.keys(access.groups))
        if (guildId) {
          const match = allowed.find(g => g.id === guildId)
          if (!match) {
            throw new Error(
              `guild ${guildId} has no allowlisted channels (or was not found) — add a channel via bun run access or /discord:access`,
            )
          }
          targetGuilds = [match]
        } else {
          targetGuilds = allowed
        }
      } else {
        const guild = 'guild' in ch ? ch.guild : null
        if (!guild) {
          throw new Error(`channel ${chatId} is not in a server`)
        }
        if (guildId && guild.id !== guildId) {
          throw new Error(`chat_id ${chatId} belongs to server ${guild.id}, not ${guildId}`)
        }
        targetGuilds = [guild]
      }
    } else {
      const allowed = await this.resolveAllowedGuilds(Object.keys(access.groups))
      if (guildId) {
        const match = allowed.find(g => g.id === guildId)
        if (!match) {
          throw new Error(
            `guild ${guildId} has no allowlisted channels (or was not found) — add a channel via bun run access or /discord:access`,
          )
        }
        targetGuilds = [match]
      } else {
        targetGuilds = allowed
      }
    }

    if (targetGuilds.length === 0) {
      return {
        content: [{ type: 'text' as const, text: '(no servers with allowlisted channels found)' }],
      }
    }

    interface ListedChannelEntry {
      guildId: string
      guildName: string
      id: string
      name: string
      typeLabel: string
      categoryName: string | null
      categoryPosition: number
      channelPosition: number
      status: string
    }

    const entries: ListedChannelEntry[] = []
    const failed: string[] = []

    for (const guild of targetGuilds) {
      try {
        const fetched = await guild.channels.fetch()
        const categories = new Map<string, { name: string; position: number }>()
        for (const ch of fetched.values()) {
          if (!ch) continue
          if (ch.type === ChannelType.GuildCategory) {
            const rawPos =
              'rawPosition' in ch && typeof ch.rawPosition === 'number' ? ch.rawPosition : 0
            categories.set(ch.id, { name: ch.name, position: rawPos })
          }
        }

        const botTarget = guild.members?.me ?? this.client.user
        const guildEntries: ListedChannelEntry[] = []
        for (const ch of fetched.values()) {
          if (!ch) continue
          const typeLabel = LISTABLE_CHANNEL_TYPES.get(ch.type)
          if (!typeLabel) continue

          if (botTarget && typeof ch.permissionsFor === 'function') {
            const perms = ch.permissionsFor(botTarget)
            if (perms && !perms.has(PermissionFlagsBits.ViewChannel)) {
              continue
            }
          }

          const policy = Object.prototype.hasOwnProperty.call(access.groups, ch.id)
            ? access.groups[ch.id]
            : undefined
          if (allowlistedOnly && !policy) continue

          const parentCat = ch.parentId ? categories.get(ch.parentId) : undefined
          const categoryName = parentCat?.name ?? ch.parent?.name ?? null
          const categoryPosition =
            parentCat?.position ?? (ch.parentId ? Number.MAX_SAFE_INTEGER : -1)
          const channelPosition =
            'rawPosition' in ch && typeof ch.rawPosition === 'number' ? ch.rawPosition : 0

          if (query) {
            const nameMatch = ch.name.toLowerCase().includes(query)
            const catMatch = categoryName ? categoryName.toLowerCase().includes(query) : false
            const idMatch = ch.id === query
            if (!nameMatch && !catMatch && !idMatch) continue
          }

          guildEntries.push({
            guildId: guild.id,
            guildName: guild.name ?? guild.id,
            id: ch.id,
            name: ch.name,
            typeLabel,
            categoryName,
            categoryPosition,
            channelPosition,
            status: formatGroupAllowlistStatus(policy),
          })
        }

        guildEntries.sort(
          (a, b) =>
            a.categoryPosition - b.categoryPosition ||
            (a.categoryName ?? '').localeCompare(b.categoryName ?? '') ||
            a.channelPosition - b.channelPosition ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
        )
        entries.push(...guildEntries)
      } catch (err) {
        failed.push(`server ${guild.id} (${(err as Error).message})`)
      }
    }

    if (failed.length === targetGuilds.length) {
      throw new Error(`could not fetch channels of ${failed.join(', ')}`)
    }

    const lines: string[] = []
    const visible = entries.slice(0, MAX_CHANNELS_LISTED)
    let currentGuildId: string | null = null
    for (const entry of visible) {
      if (entry.guildId !== currentGuildId) {
        if (lines.length > 0) lines.push('')
        lines.push(`Server: ${entry.guildName} (guild_id: ${entry.guildId})`)
        currentGuildId = entry.guildId
      }
      const meta = [
        `id: ${entry.id}`,
        `type: ${entry.typeLabel}`,
        ...(entry.categoryName ? [`category: ${entry.categoryName}`] : []),
        entry.status,
      ].join(', ')
      lines.push(`- #${entry.name} (${meta})`)
    }

    if (entries.length === 0) {
      if (query) {
        lines.push(
          allowlistedOnly
            ? `(no allowlisted channels match "${query}")`
            : `(no channels match "${query}")`,
        )
      } else {
        lines.push(
          allowlistedOnly
            ? '(no allowlisted text, announcement, or forum channels found)'
            : '(no visible text, announcement, or forum channels found)',
        )
      }
    }

    if (entries.length > MAX_CHANNELS_LISTED) {
      lines.push(`(showing ${MAX_CHANNELS_LISTED} of ${entries.length} — pass query to narrow)`)
    }
    if (failed.length > 0) {
      lines.push(`(partial list — could not fetch channels of ${failed.join(', ')})`)
    }

    return { content: [{ type: 'text' as const, text: lines.join('\n') }] }
  }

  private async toolEditMessage(args: Record<string, unknown>) {
    const ch = await this.fetchAllowedChannel(String(args.chat_id ?? ''))
    const msg = await ch.messages.fetch(String(args.message_id ?? ''))
    const nextText = String(args.text ?? '')
    const formattedText = formatMarkdownTables(nextText)
    const edited = await msg.edit(formattedText)
    if (ch.isThread()) {
      this.onThreadMessage?.(ch.id, ch.parentId, nextText)
    }
    return { content: [{ type: 'text' as const, text: `edited (id: ${edited.id})` }] }
  }

  private async toolDownloadAttachment(args: Record<string, unknown>) {
    const ch = await this.fetchAllowedChannel(String(args.chat_id ?? ''))
    const msg = await ch.messages.fetch(String(args.message_id ?? ''))
    if (msg.attachments.size === 0) {
      return { content: [{ type: 'text' as const, text: 'message has no attachments' }] }
    }
    const lines: string[] = []
    for (const att of msg.attachments.values()) {
      const filePath = await this.downloadAttachment(att)
      const kb = (att.size / 1024).toFixed(0)
      lines.push(
        `  ${filePath}  (${safeAttachmentName(att.name, att.id)}, ${att.contentType ?? 'unknown'}, ${kb}KB)`,
      )
    }
    return {
      content: [
        { type: 'text' as const, text: `downloaded ${lines.length} attachment(s):\n${lines.join('\n')}` },
      ],
    }
  }

  private async toolCreateThread(args: Record<string, unknown>) {
    const ch = await this.fetchAllowedChannel(String(args.chat_id ?? ''))
    if (ch.isThread()) {
      throw new Error(
        `chat_id is already a thread — reply in it, or pass its parent channel ${ch.parentId} to start a new one`,
      )
    }
    if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) {
      throw new Error('threads need a server text or announcement channel, not a DM or voice chat')
    }
    const message_id = args.message_id ? String(args.message_id) : undefined
    let text: string
    try {
      const thread = await ch.threads.create({
        name: String(args.name ?? 'Thread').slice(0, 100),
        startMessage: message_id,
      })
      text = `thread created (id: ${thread.id})`
    } catch (err) {
      const code = (err as { code?: unknown }).code
      if (code === 50001 || code === 50013) {
        throw new Error(
          `${(err as Error).message} — check that the bot has Create Public Threads, View Channel and Read Message History in this channel`,
        )
      }
      if (code === 10008) {
        throw new Error(
          `no message ${message_id} in channel ${ch.id} — it may be deleted or in another channel`,
        )
      }
      if (code !== 160004) throw err
      text = `message already has a thread, which keeps its current name (id: ${message_id})`
    }
    text += ' — use it as chat_id to reply there.'
    const parentGroup = this.accessStore.load().groups[ch.id]
    if (parentGroup?.responseMode === 'dynamic') {
      text +=
        ' As in the parent channel, dynamic response mode is active there (you observe all messages and choose whether to reply or output NO_REPLY).'
    } else if (parentGroup?.requireMention ?? true) {
      text +=
        ' As in the parent channel, people must @mention you or reply to one of your messages to reach you there.'
    }
    return { content: [{ type: 'text' as const, text }] }
  }

  /**
   * Archives (and optionally locks) an allowlisted Discord thread, optionally
   * posting a final message beforehand.
   */
  async archiveThread(
    threadId: string,
    options?: ArchiveThreadOptions,
  ): Promise<ArchiveThreadResult> {
    const ch = await this.fetchAllowedChannel(threadId)
    if (!ch.isThread()) {
      throw new Error(`channel ${threadId} is not a thread`)
    }

    const alreadyArchived = Boolean(ch.archived)
    const wantLocked = Boolean(options?.locked)
    const finalMessage = options?.message?.trim() ?? ''

    if (alreadyArchived && options?.skipIfArchived) {
      this.onThreadArchived?.(ch.id)
      return {
        threadId: ch.id,
        alreadyArchived: true,
        locked: Boolean(ch.locked),
        sentMessageIds: [],
      }
    }

    const willSendFinalMessage = Boolean(finalMessage && (!alreadyArchived || !ch.locked))
    const willNeedEdit = !alreadyArchived || willSendFinalMessage || (wantLocked && !ch.locked)

    // Pre-check Manage Threads permission before sending a closing notice so we
    // never leave a misleading "archiving thread" message if ch.edit() will fail.
    if (willNeedEdit) {
      const botUser = this.client.user
      if (
        botUser &&
        typeof ch.permissionsFor === 'function' &&
        ch.ownerId != null &&
        ch.ownerId !== botUser.id
      ) {
        const perms = ch.permissionsFor(botUser)
        if (perms && !perms.has(PermissionFlagsBits.ManageThreads)) {
          throw new Error(
            'Missing Permissions — check that the bot has Manage Threads permission in this channel',
          )
        }
      }
    }

    const sentMessageIds: string[] = []
    if (willSendFinalMessage) {
      const access = this.accessStore.load()
      const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
      const mode = access.chunkMode ?? 'newline'
      const formattedFinalMessage = formatMarkdownTables(finalMessage)
      const chunks = chunkText(formattedFinalMessage, limit, mode)
      for (const chunk of chunks) {
        const sent = await ch.send({ content: chunk })
        if (sent?.id) {
          this.noteSent(sent.id)
          sentMessageIds.push(sent.id)
        }
      }
    }

    const needsEdit = !alreadyArchived || sentMessageIds.length > 0 || (wantLocked && !ch.locked)
    if (needsEdit) {
      try {
        await ch.edit({
          archived: true,
          ...(wantLocked ? { locked: true } : {}),
          ...(options?.reason ? { reason: options.reason } : {}),
        })
      } catch (err) {
        const code = (err as { code?: unknown }).code
        if (code === 50001 || code === 50013) {
          throw new Error(
            `${(err as Error).message} — check that the bot has Manage Threads permission in this channel`,
          )
        }
        throw err
      }
    }

    this.onThreadArchived?.(ch.id)
    if (options?.caller) {
      // Pass parentChannelId=null so only a session running directly inside this
      // thread has its fallback reply suppressed (preventing accidental unarchive).
      this.onReplySent?.(ch.id, null, options.caller)
    }

    return {
      threadId: ch.id,
      alreadyArchived,
      locked: wantLocked || Boolean(ch.locked),
      sentMessageIds,
    }
  }

  private async toolArchiveThread(args: Record<string, unknown>, caller: ToolCaller) {
    const threadId = String(args.thread_id ?? args.chat_id ?? '').trim()
    if (!threadId) {
      throw new Error('thread_id (or chat_id) is required')
    }
    const message = typeof args.message === 'string' ? args.message : undefined
    const locked = typeof args.locked === 'boolean' ? args.locked : false
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined

    const res = await this.archiveThread(threadId, {
      message,
      locked,
      reason,
      caller,
    })

    if (res.alreadyArchived && res.sentMessageIds.length === 0 && !locked) {
      return {
        content: [{ type: 'text' as const, text: `thread ${res.threadId} is already archived` }],
      }
    }

    const parts: string[] = [
      res.locked
        ? `thread ${res.threadId} archived and locked`
        : `thread ${res.threadId} archived`,
    ]
    if (res.sentMessageIds.length > 0) {
      parts.push(`final message sent (ids: ${res.sentMessageIds.join(', ')})`)
    }
    return { content: [{ type: 'text' as const, text: parts.join(' — ') }] }
  }

  private async toolWatchPr(args: Record<string, unknown>) {
    if (!this.prWatchHandler) {
      return {
        content: [{ type: 'text' as const, text: 'GitHub PR watcher is disabled on this bridge' }],
        isError: true,
      }
    }

    const threadId = String(args.thread_id ?? args.chat_id ?? '').trim()
    if (!threadId) {
      throw new Error('thread_id (or chat_id) is required')
    }
    const ch = await this.fetchAllowedChannel(threadId)
    if (!ch.isThread()) {
      throw new Error(`channel ${threadId} is not a thread`)
    }

    const prUrl = typeof args.pr_url === 'string' ? args.pr_url.trim() : ''
    const unwatch = args.unwatch === true
    if (unwatch) {
      const res = this.prWatchHandler.untrack(ch.id, prUrl || undefined)
      return { content: [{ type: 'text' as const, text: res.message }] }
    }

    if (!prUrl) {
      throw new Error('pr_url is required (e.g. https://github.com/owner/repo/pull/123)')
    }
    const res = this.prWatchHandler.trackFromUrl(ch.id, prUrl, {
      parentChannelId: ch.parentId,
      source: 'explicit',
    })
    return {
      content: [{ type: 'text' as const, text: res.message }],
      ...(res.tracked ? {} : { isError: true }),
    }
  }
}
