#!/usr/bin/env bun
import {
  ChannelType,
  Client,
  GatewayIntentBits,
  MessageType,
  Partials,
  type Message,
  type TextBasedChannel,
} from 'discord.js'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { AgySessionManager, selectPrewarmChannels } from './agy-session.ts'
import {
  AUTH_RELOGIN_HINT,
  type AgyAuthRequiredError,
  AuthAlertTracker,
  isAuthRequiredError,
} from './auth-guard.ts'
import { chunkText } from './chunk.ts'
import { formatMarkdownTables } from './markdown-table.ts'
import {
  type AccessConfig,
  AccessStore,
  type GroupResponseMode,
  MAX_CHUNK_LIMIT,
  type PermissionMode,
  type VoiceTtsEngine,
  getStateDir,
  getStatePaths,
  issuePairingCode,
  loadRuntimeConfig,
  loadVoiceConfig,
  pruneExpiredPending,
  safeAttachmentName,
} from './config.ts'
import {
  DiscordSubagentStatusBoard,
  formatBusySessionNotice,
  formatBusyThreadWorkerNotice,
  formatDurationShort,
} from './discord-status.ts'
import { waitForDiscordConnectivity } from './discord-login.ts'
import { DiscordToolbox } from './discord-tools.ts'
import { startDiscordMcpServer } from './mcp-server.ts'
import {
  GitHubPrWatcher,
  isPrWebhookCandidate,
  shouldObserveExternalBotThreadMessage,
  shouldObserveUnmentionedThreadMessage,
} from './pr-watcher.ts'
import {
  StreamingReplyController,
  type StreamedMessageHandle,
} from './reply-streamer.ts'
import {
  evaluateGroupPolicy,
  needsMentionCheck,
  shouldSuppressFallbackReply,
} from './response-policy.ts'
import { SubagentManager, formatCompletedUpdatesBlock } from './subagent-manager.ts'
import { TerminalDashboard } from './terminal-dashboard.ts'
import { LocalVoiceEngine } from './voice-engine.ts'
import { VoiceManager } from './voice-manager.ts'
import {
  StreamingSpeechSegmenter,
  buildVoiceInboundPrompt,
  prepareTextForSpeech,
  splitIntoSpeechChunks,
} from './voice-speech.ts'

const stateDir = getStateDir()
const runtime = loadRuntimeConfig(stateDir)
const accessStore = new AccessStore(stateDir, runtime.staticMode)

const client = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ],
  // DMs arrive as partial channels — messageCreate never fires without this.
  partials: [Partials.Channel],
})

interface VoiceReplyCapture {
  texts: string[]
  onToolReply?: (text: string) => void
}

const channelLabels = new Map<string, string>()
const lastBusyNoticeAt = new Map<string, number>()
const voiceReplyCaptures = new Map<string, VoiceReplyCapture>()
const authAlerts = new AuthAlertTracker()

const BUSY_NOTICE_IMMEDIATE_AGE_MS = 5_000
const BUSY_NOTICE_DELAY_MS = 3_000
const BUSY_NOTICE_COOLDOWN_MS = 15_000

let sessions: AgySessionManager
let subagents: SubagentManager
let discordStatusBoard: DiscordSubagentStatusBoard
let prWatcher: GitHubPrWatcher
let voiceManager: VoiceManager
let dashboard: TerminalDashboard | null = null
let connectedBotTag = ''

const useDashboard =
  runtime.streamLog &&
  (runtime.dashboardMode === 'on' ||
    (runtime.dashboardMode === 'auto' && Boolean(process.stdout.isTTY)))

function notifyAuthRecovered(): void {
  if (authAlerts.markRecovered()) {
    console.log('[bridge] Antigravity CLI authentication recovered.')
    dashboard?.requestRender()
  }
}

function notifyAuthRequired(sourceChatId: string, _err: AgyAuthRequiredError): void {
  const label = channelLabels.get(sourceChatId) ?? sourceChatId
  console.error(`[bridge] AUTH EXPIRED (detected in ${label}): ${AUTH_RELOGIN_HINT}`)
  dashboard?.requestRender()
  if (!authAlerts.recordFailure()) return

  const access = accessStore.load()
  const sourceChannel = client.channels.cache.get(sourceChatId)
  const sourceDmRecipientId =
    sourceChannel?.type === ChannelType.DM ? sourceChannel.recipientId : null

  const alertText =
    `⚠️ **Antigravity CLI authentication expired** (detected while handling ${label}).\n` +
    AUTH_RELOGIN_HINT

  for (const userId of access.allowFrom) {
    // Avoid sending a duplicate DM when the triggering message is already in that owner's DM.
    if (sourceDmRecipientId && sourceDmRecipientId === userId) continue
    void (async () => {
      try {
        const user = await client.users.fetch(userId)
        const dm = await user.createDM()
        const sent = await dm.send(alertText)
        if (sent?.id) toolbox.noteSent(sent.id)
      } catch (dmErr) {
        process.stderr.write(
          `[bridge] failed to DM owner ${userId} about auth expiry: ${dmErr}\n`,
        )
      }
    })()
  }
}

const toolbox = new DiscordToolbox(
  client,
  accessStore,
  (targetChatId, parentChannelId, caller, text) => {
    if (caller.kind === 'subagent') {
      subagents?.markReplied(caller.subagentId, targetChatId, parentChannelId)
    } else {
      sessions?.markReplied(targetChatId, parentChannelId)
      if (text) {
        const capture =
          voiceReplyCaptures.get(targetChatId) ??
          (parentChannelId ? voiceReplyCaptures.get(parentChannelId) : undefined)
        if (capture) {
          capture.texts.push(text)
          try {
            capture.onToolReply?.(text)
          } catch {}
        }
      }
    }
  },
  {
    subagentThreadMode: runtime.subagentThreads,
    onThreadMessage: (threadId, parentChannelId, text) => {
      prWatcher?.observeText(threadId, text, { parentChannelId })
    },
    onThreadArchived: threadId => {
      prWatcher?.untrackThread(threadId)
    },
  },
)

prWatcher = new GitHubPrWatcher({
  stateDir,
  enabled: runtime.prWatchEnabled,
  pollIntervalMs: runtime.prWatchIntervalMs,
  archiveOnClose: runtime.prWatchArchiveOnClose,
  ghBin: runtime.ghBin,
  hasActiveWork: threadId => {
    if (!subagents) return false
    const { running, queued } = subagents.getSummary()
    return (
      running.some(
        r => r.threadId === threadId || r.deliveryChatId === threadId || r.chatId === threadId,
      ) ||
      queued.some(
        r => r.threadId === threadId || r.deliveryChatId === threadId || r.chatId === threadId,
      )
    )
  },
  archiveThread: async (threadId, notice) => {
    return await toolbox.archiveThread(threadId, {
      message: notice,
      skipIfArchived: true,
      reason: 'Linked GitHub PR merged/closed',
    })
  },
})

toolbox.setPrWatchHandler(runtime.prWatchEnabled ? prWatcher : null)

const mcpBridge = startDiscordMcpServer(toolbox, {
  enableSubagents: runtime.subagentsEnabled,
})

if (useDashboard) {
  dashboard = new TerminalDashboard({
    getSnapshot: () => {
      const summary = subagents
        ? subagents.getSummary()
        : { running: [], queued: [], recent: [], maxConcurrent: runtime.maxSubagents }
      return {
        meta: {
          botTag: connectedBotTag,
          cwd: runtime.defaultCwd,
          permissionMode: runtime.permissionMode,
          mcpUrl: mcpBridge.url,
          channelCount: Object.keys(accessStore.load().groups).length,
          subagentsEnabled: runtime.subagentsEnabled,
          coordinatorEffort: runtime.coordinatorEffort,
          subagentEffort: runtime.subagentEffort,
          authExpired: authAlerts.isExpired,
        },
        coordinators: sessions ? sessions.getAllStatuses() : [],
        running: summary.running,
        queued: summary.queued,
        recent: summary.recent,
        maxConcurrent: summary.maxConcurrent,
      }
    },
    onCancelSubagent: id => subagents.cancel(id),
    onQuit: () => shutdown('SIGINT'),
  })
}

sessions = new AgySessionManager(runtime, {
  stateDir,
  extraAddDirs: [mcpBridge.runtimeDir],
  onAuthRequired: notifyAuthRequired,
  onAuthRecovered: notifyAuthRecovered,
  onStateChange: () => dashboard?.requestRender(),
  createLogWriter: dashboard ? () => dashboard!.createCoordinatorLogWriter() : undefined,
})

async function sendTextToChannel(
  chatId: string,
  text: string,
  access: AccessConfig,
  replyTo?: string,
): Promise<void> {
  const ch = await toolbox.fetchAllowedChannel(chatId)
  if (!isSendable(ch)) return
  const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
  const mode = access.chunkMode ?? 'newline'
  const replyMode = access.replyToMode ?? 'first'
  const formattedText = formatMarkdownTables(text)
  const chunks = chunkText(formattedText, limit, mode)

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    const shouldReplyTo =
      replyTo != null && replyMode !== 'off' && (replyMode === 'all' || i === 0)
    const sent = await ch.send({
      content: chunk,
      ...(shouldReplyTo
        ? {
            reply: { messageReference: replyTo, failIfNotExists: false },
            allowedMentions: { repliedUser: false },
          }
        : {}),
    })
    if (sent?.id) toolbox.noteSent(sent.id)
  }
  if (ch.isThread()) {
    prWatcher.observeText(ch.id, text, { parentChannelId: ch.parentId })
  }
}

function startChannelTyping(chatId: string): () => void {
  let stopped = false
  let timer: ReturnType<typeof setInterval> | null = null
  let resolvedChannel: (TextBasedChannel & { send: Function; sendTyping: Function }) | null = null
  let fetching = false

  const pulse = () => {
    if (stopped) return
    if (!resolvedChannel) {
      const cached = client.channels.cache.get(chatId)
      if (cached && cached.isTextBased() && isSendable(cached)) {
        resolvedChannel = cached
      } else if (!fetching) {
        fetching = true
        void client.channels
          .fetch(chatId)
          .then(ch => {
            if (!stopped && ch && ch.isTextBased() && isSendable(ch)) {
              resolvedChannel = ch
              void ch.sendTyping().catch(() => {})
            }
          })
          .catch(() => {})
          .finally(() => {
            fetching = false
          })
        return
      } else {
        return
      }
    }
    if (!resolvedChannel) return
    void resolvedChannel.sendTyping().catch(() => {})
  }

  pulse()
  timer = setInterval(pulse, 8000)

  return () => {
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }
}

async function sendLiveMessage(chatId: string, content: string): Promise<string | null> {
  const ch = await toolbox.fetchAllowedChannel(chatId)
  if (!isSendable(ch)) return null
  const sent = await ch.send({ content, allowedMentions: { parse: [] } })
  if (sent?.id) {
    toolbox.noteSent(sent.id)
    return sent.id
  }
  return null
}

async function editLiveMessage(chatId: string, messageId: string, content: string): Promise<boolean> {
  const ch = await toolbox.fetchAllowedChannel(chatId)
  await ch.messages.edit(messageId, { content, allowedMentions: { parse: [] } })
  return true
}

subagents = new SubagentManager({
  runtime,
  createWorkerRuntimeDir: id => mcpBridge.createWorkerRuntimeDir(id),
  getChatDefaults: chatId => {
    const st = sessions.get(chatId).getStatus()
    return {
      cwd: st.cwd,
      permissionMode: st.permissionMode,
      channelLabel: channelLabels.get(chatId),
    }
  },
  deliverText: async (chatId, text, replyTo) => {
    await sendTextToChannel(chatId, text, accessStore.load(), replyTo)
  },
  deliverError: async (chatId, text, replyTo) => {
    await sendTextToChannel(chatId, text, accessStore.load(), replyTo)
  },
  deliverNotice: async (chatId, text) => {
    const ch = await toolbox.fetchAllowedChannel(chatId)
    if (!isSendable(ch)) return
    const sent = await ch.send({ content: text, allowedMentions: { parse: [] } })
    if (sent?.id) toolbox.noteSent(sent.id)
  },
  sendProgressMessage: sendLiveMessage,
  editProgressMessage: editLiveMessage,
  startTyping: chatId => startChannelTyping(chatId),
  onAuthRequired: notifyAuthRequired,
  onAuthRecovered: notifyAuthRecovered,
  onStateChange: chatId => {
    dashboard?.requestRender()
    discordStatusBoard?.notifyChange(chatId)
  },
  onWorkerCompleted: record => {
    if (record.threadId && record.conversationId) {
      sessions.seedConversation(record.threadId, {
        conversationId: record.conversationId,
        cwd: record.cwd,
        permissionMode: record.permissionMode,
        updatedAt: new Date().toISOString(),
      })
    }
  },
  createLogWriter: dashboard ? record => dashboard!.createSubagentLogWriter(record.id) : undefined,
})

discordStatusBoard = new DiscordSubagentStatusBoard({
  enabled: runtime.subagentsEnabled && runtime.discordLiveStatus,
  subagents,
  sendStatusMessage: sendLiveMessage,
  editStatusMessage: editLiveMessage,
})

toolbox.setSubagentHandler(runtime.subagentsEnabled ? subagents : null)

const voiceConfig = runtime.voice ?? loadVoiceConfig(stateDir)
const voiceEngine = new LocalVoiceEngine(voiceConfig)
voiceManager = new VoiceManager({
  client,
  accessStore,
  engine: voiceEngine,
  config: voiceConfig,
  postTextNotice: async (chatId, text) => {
    try {
      const ch = await toolbox.fetchAllowedChannel(chatId)
      if (!isSendable(ch)) return
      const sent = await ch.send({ content: text, allowedMentions: { parse: [] } })
      if (sent?.id) toolbox.noteSent(sent.id)
    } catch (err) {
      console.error(`[voice] Failed to post notice to ${chatId}:`, err)
    }
  },
  handleUtterance: async evt => {
    const cachedCh = client.channels.cache.get(evt.textChannelId)
    const ch =
      cachedCh && cachedCh.isTextBased()
        ? cachedCh
        : await toolbox.fetchAllowedChannel(evt.textChannelId)
    const textChannelName =
      'name' in ch && typeof ch.name === 'string' && ch.name ? ch.name : undefined
    const channelLabel = textChannelName ? `#${textChannelName}` : evt.textChannelId
    channelLabels.set(evt.textChannelId, channelLabel)

    // Mirror the spoken transcript into text chat in parallel so Discord REST never delays agy
    let transcriptPostPromise: Promise<void> = Promise.resolve()
    if (isSendable(ch)) {
      transcriptPostPromise = (async () => {
        try {
          const sent = await ch.send({
            content: `🎙️ **@${evt.username}**: ${evt.transcript}`,
            allowedMentions: { parse: [] },
          })
          if (sent?.id) toolbox.noteSent(sent.id)
        } catch (err) {
          console.error(`[voice] Failed to post transcript to ${evt.textChannelId}:`, err)
        }
      })()
    }

    const stopTyping = startChannelTyping(evt.textChannelId)
    const speechStream = evt.createSpeechStream({ trailingSilenceMs: 45 })
    const segmenter = new StreamingSpeechSegmenter({
      maxSpeechChars: voiceConfig.maxSpeechChars,
    })
    let repliedViaTool = false
    let spokenViaTool = false

    const pushFullTextToSpeech = (rawText: string) => {
      const cleaned = prepareTextForSpeech(rawText, voiceConfig.maxSpeechChars)
      if (!cleaned) return
      for (const chunk of splitIntoSpeechChunks(cleaned)) {
        speechStream.push(chunk)
      }
    }

    const capture: VoiceReplyCapture = {
      texts: [],
      onToolReply: text => {
        repliedViaTool = true
        if (!segmenter.hasEmitted) {
          spokenViaTool = true
          pushFullTextToSpeech(text)
        }
      },
    }
    voiceReplyCaptures.set(evt.textChannelId, capture)

    let textStreamer: StreamingReplyController | null = null
    const access = accessStore.load()
    if (runtime.streamReplies && isSendable(ch)) {
      const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
      const chunkMode = access.chunkMode ?? 'newline'
      textStreamer = new StreamingReplyController({
        chunkLimit: limit,
        chunkMode,
        editIntervalMs: runtime.streamEditIntervalMs,
        sendChunk: async (content): Promise<StreamedMessageHandle | null> => {
          // Ensure transcript mirror appears above the assistant reply
          await transcriptPostPromise
          const sent = (await ch.send(content)) as Message
          if (!sent?.id) return null
          toolbox.noteSent(sent.id)
          const sentRef = sent
          return {
            id: sentRef.id,
            edit: async nextContent => {
              await sentRef.edit({ content: nextContent })
            },
            delete: async () => {
              await sentRef.delete()
            },
          }
        },
        onError: err => {
          console.warn(`[voice] Stream text mirror warning for ${evt.textChannelId}:`, err)
        },
      })
    }

    try {
      const completedUpdates = subagents.drainCompletedUpdates(evt.textChannelId)
      const subagentUpdatesBlock = formatCompletedUpdatesBlock(completedUpdates)
      const prompt = buildVoiceInboundPrompt({
        chatId: evt.textChannelId,
        textChannelName,
        voiceChannelId: evt.voiceChannelId,
        voiceChannelName: evt.voiceChannelName,
        userId: evt.userId,
        username: evt.username,
        transcript: evt.transcript,
        subagentUpdatesBlock: subagentUpdatesBlock || undefined,
      })

      const session = sessions.get(evt.textChannelId)
      const turnResult = await session.send(
        prompt,
        {
          channelLabel,
          author: evt.username,
          preview: `🎙 ${evt.transcript}`,
          modeLabel: 'voice',
        },
        {
          onTextDelta: (delta, stepIndex) => {
            if (!repliedViaTool) {
              for (const chunk of segmenter.push(delta, stepIndex)) {
                speechStream.push(chunk)
              }
            }
            textStreamer?.onTextDelta(delta, stepIndex)
          },
          onRepliedViaTool: () => {
            repliedViaTool = true
            textStreamer?.abort()
          },
        },
      )

      if (turnResult.repliedViaTool) {
        textStreamer?.abort()
        session.logDeliveryOutcome('replied via Discord tool + voice')
        if (!spokenViaTool) {
          for (const tail of segmenter.flush()) {
            speechStream.push(tail)
          }
          if (!speechStream.hasChunks) {
            const spoken = capture.texts.join('\n').trim() || turnResult.response.trim()
            if (spoken) pushFullTextToSpeech(spoken)
          }
        }
        await Promise.all([transcriptPostPromise, speechStream.finish()])
        return { alreadySpoken: true }
      }

      if (!shouldSuppressFallbackReply(turnResult, { isDynamic: false })) {
        const text = turnResult.response.trim()
        for (const tail of segmenter.flush()) {
          speechStream.push(tail)
        }
        if (!speechStream.hasChunks && text) {
          pushFullTextToSpeech(text)
        }

        const textDelivery = (async () => {
          await transcriptPostPromise
          if (!text) return
          if (textStreamer) {
            const outcome = await textStreamer.finalize(text)
            if (ch.isThread()) {
              prWatcher.observeText(ch.id, text, { parentChannelId: ch.parentId })
            }
            session.logDeliveryOutcome(
              outcome.usedStreaming ? 'streamed to Discord + voice' : 'posted to Discord + voice',
            )
          } else {
            await sendTextToChannel(evt.textChannelId, text, accessStore.load())
            session.logDeliveryOutcome('posted to Discord + voice')
          }
        })()

        await Promise.all([textDelivery, speechStream.finish()])
        return { alreadySpoken: true }
      }

      textStreamer?.abort()
      speechStream.abort()
      await transcriptPostPromise
      session.logDeliveryOutcome('silent (NO_REPLY)', true)
      return null
    } catch (err) {
      textStreamer?.abort()
      speechStream.abort()
      const errMsg = err instanceof Error ? err.message : String(err)
      console.error(`[voice] Error handling utterance in ${evt.textChannelId}:`, errMsg)
      if (isAuthRequiredError(err)) {
        await sendTextToChannel(
          evt.textChannelId,
          `⚠️ **Antigravity CLI authentication expired.** ${AUTH_RELOGIN_HINT}`,
          accessStore.load(),
        ).catch(() => {})
        return {
          spokenText:
            'Antigravity authentication expired. Please sign back in on the host machine.',
        }
      }
      await sendTextToChannel(
        evt.textChannelId,
        `Error from Antigravity:\n\`\`\`\n${errMsg.slice(0, 1500)}\n\`\`\``,
        accessStore.load(),
      ).catch(() => {})
      return {
        spokenText: 'I ran into an error handling that. Check the text channel for details.',
      }
    } finally {
      textStreamer?.abort()
      if (voiceReplyCaptures.get(evt.textChannelId) === capture) {
        voiceReplyCaptures.delete(evt.textChannelId)
      }
      stopTyping()
    }
  },
})

const VALID_MODES: PermissionMode[] = [
  'always-proceed',
  'accept-edits',
  'plan',
  'default',
  'dangerously-skip-permissions',
]

function isSendable(
  ch: TextBasedChannel,
): ch is TextBasedChannel & { send: Function; sendTyping: Function } {
  return 'send' in ch && typeof ch.send === 'function'
}

type GateResult =
  | {
      action: 'deliver'
      access: AccessConfig
      responseMode: GroupResponseMode
      mentioned: boolean
      isDynamicAmbient: boolean
    }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

function createRefFetcher(msg: Message): () => Promise<Message | null> {
  let fetched = false
  let cached: Message | null = null
  return async () => {
    if (!msg.reference?.messageId) return null
    if (!fetched) {
      fetched = true
      try {
        cached = await msg.fetchReference()
      } catch {
        cached = null
      }
    }
    return cached
  }
}

async function isMentioned(
  msg: Message,
  getRef: () => Promise<Message | null>,
  extraPatterns?: string[],
): Promise<boolean> {
  if (client.user && msg.mentions.has(client.user)) return true

  // Reply to one of our messages counts as an implicit mention.
  const refId = msg.reference?.messageId
  if (refId) {
    if (toolbox.recentSentIds.has(refId)) return true
    const ref = await getRef()
    if (ref?.author.id === client.user?.id) return true
  }

  const text = msg.content
  for (const pat of extraPatterns ?? []) {
    try {
      if (new RegExp(pat, 'i').test(text)) return true
    } catch {}
  }
  return false
}

async function gate(msg: Message, getRef: () => Promise<Message | null>): Promise<GateResult> {
  const access = accessStore.load()
  const pruned = pruneExpiredPending(access)
  if (pruned) accessStore.save(access)

  if (access.dmPolicy === 'disabled') return { action: 'drop' }

  const senderId = msg.author.id
  const isDM = msg.channel.type === ChannelType.DM

  if (isDM) {
    if (access.allowFrom.includes(senderId)) {
      return {
        action: 'deliver',
        access,
        responseMode: 'always',
        mentioned: true,
        isDynamicAmbient: false,
      }
    }
    if (access.dmPolicy === 'allowlist') return { action: 'drop' }

    const res = issuePairingCode(access, senderId, msg.author.username, msg.channelId)
    if (res.action === 'pair') {
      accessStore.save(access)
    }
    return res
  }

  // Threads inherit their parent channel's opt-in policy while keeping their own agy conversation.
  const policyChannelId = msg.channel.isThread()
    ? (msg.channel.parentId ?? msg.channelId)
    : msg.channelId
  const policy = access.groups[policyChannelId]
  if (!policy) return { action: 'drop' }

  const mentioned = needsMentionCheck(policy)
    ? await isMentioned(msg, getRef, access.mentionPatterns)
    : false
  const decision = evaluateGroupPolicy(policy, senderId, mentioned)
  if (decision.action === 'drop') return { action: 'drop' }

  return {
    action: 'deliver',
    access,
    responseMode: decision.responseMode,
    mentioned: decision.mentioned,
    isDynamicAmbient: decision.isDynamicAmbient,
  }
}

/**
 * Polls <STATE_DIR>/approved/<senderId> written by `bun run access pair` or
 * `/discord:access pair` and sends a confirmation DM to the newly paired user.
 */
function checkApprovals(): void {
  const { approvedDir } = getStatePaths(stateDir)
  let files: string[]
  try {
    files = readdirSync(approvedDir)
  } catch {
    return
  }
  if (files.length === 0) return

  for (const senderId of files) {
    const file = join(approvedDir, senderId)
    let dmChannelId: string
    try {
      dmChannelId = readFileSync(file, 'utf8').trim()
    } catch {
      rmSync(file, { force: true })
      continue
    }
    if (!dmChannelId) {
      rmSync(file, { force: true })
      continue
    }

    void (async () => {
      try {
        const ch = await toolbox.fetchTextChannel(dmChannelId)
        if (isSendable(ch)) {
          const sent = await ch.send('Paired! Say hi to Antigravity.')
          if (sent?.id) toolbox.noteSent(sent.id)
        }
      } catch (err) {
        process.stderr.write(`[bridge] failed to send approval confirm: ${err}\n`)
      } finally {
        rmSync(file, { force: true })
      }
    })()
  }
}

if (!runtime.staticMode) {
  setInterval(checkApprovals, 5000).unref()
}

function escapeXmlAttr(val: string): string {
  return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

async function buildInboundPrompt(
  msg: Message,
  cleanedText: string,
  getRef: () => Promise<Message | null>,
  options?: {
    responseMode?: GroupResponseMode
    mentioned?: boolean
    subagentUpdatesBlock?: string
    queueNote?: string
  },
): Promise<string> {
  const attrs: Array<[string, string]> = [
    ['source', 'discord'],
    ['chat_id', msg.channelId],
    ['message_id', msg.id],
    ['user', msg.author.username],
    ['user_id', msg.author.id],
    ['ts', msg.createdAt.toISOString()],
  ]

  if (msg.channel.type !== ChannelType.DM && 'name' in msg.channel && msg.channel.name) {
    attrs.push(['channel_name', `#${msg.channel.name}`])
  }

  if (options?.responseMode === 'dynamic') {
    attrs.push(['mode', 'dynamic'])
    attrs.push(['mentioned', options.mentioned ? 'true' : 'false'])
  }

  const downloadedNote: string[] = []
  if (msg.attachments.size > 0) {
    const attachments = [...msg.attachments.values()]
    const atts = attachments.map(att => {
      const kb = (att.size / 1024).toFixed(0)
      return `${safeAttachmentName(att.name, att.id)} (${att.contentType ?? 'unknown'}, ${kb}KB)`
    })
    if (runtime.autoDownloadAttachments) {
      const results = await Promise.all(
        attachments.map(async att => {
          try {
            const localPath = await toolbox.downloadAttachment(att)
            return `- ${localPath} (${safeAttachmentName(att.name, att.id)})`
          } catch (err) {
            console.error(`[bridge] Auto-download failed for attachment ${att.id}:`, err)
            return null
          }
        }),
      )
      for (const note of results) {
        if (note) downloadedNote.push(note)
      }
    }
    attrs.push(['attachment_count', String(atts.length)])
    attrs.push(['attachments', atts.join('; ')])
  }

  if (msg.reference?.messageId) {
    attrs.push(['reply_to_message_id', msg.reference.messageId])
  }

  const attrStr = attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')
  const bodyLines: string[] = []

  if (msg.reference?.messageId) {
    const ref = await getRef()
    if (ref) {
      const refPreview = ref.content.replace(/[\r\n]+/g, ' ⏎ ').slice(0, 600)
      bodyLines.push(`[Replying to @${ref.author.username} (${ref.id}): ${refPreview}]`)
    }
  }

  if (downloadedNote.length > 0) {
    bodyLines.push('[Auto-downloaded attachments:]', ...downloadedNote)
  }

  if (options?.queueNote) {
    bodyLines.push(options.queueNote)
  }

  bodyLines.push(cleanedText || (msg.attachments.size > 0 ? '(attachment)' : ''))

  const channelBlock = `<channel ${attrStr}>\n${bodyLines.join('\n')}\n</channel>`
  return options?.subagentUpdatesBlock
    ? `${options.subagentUpdatesBlock}\n\n${channelBlock}`
    : channelBlock
}

async function sendFallbackReply(msg: Message, text: string, access: AccessConfig): Promise<void> {
  const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
  const mode = access.chunkMode ?? 'newline'
  const replyMode = access.replyToMode ?? 'first'
  const formattedText = formatMarkdownTables(text)
  const chunks = chunkText(formattedText, limit, mode)

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    const shouldReplyTo = replyMode !== 'off' && (replyMode === 'all' || i === 0)
    if (shouldReplyTo) {
      const sent = await msg.reply({ content: chunk, allowedMentions: { repliedUser: false } })
      toolbox.noteSent(sent.id)
    } else if (isSendable(msg.channel)) {
      const sent = await msg.channel.send(chunk)
      if (sent?.id) toolbox.noteSent(sent.id)
    }
  }
  if (msg.channel.isThread()) {
    prWatcher.observeText(msg.channelId, text, { parentChannelId: msg.channel.parentId })
  }
}

async function handleVoiceJoin(msg: Message): Promise<boolean> {
  if (!msg.guild) {
    const sent = await msg.reply(
      'Voice channels are only available in a Discord server — run `!join` in an allowlisted server channel while in a voice channel.',
    )
    toolbox.noteSent(sent.id)
    return true
  }
  const member =
    msg.member ?? (await msg.guild.members.fetch(msg.author.id).catch(() => null))
  if (!member) {
    const sent = await msg.reply('Could not resolve your server membership for voice join.')
    toolbox.noteSent(sent.id)
    return true
  }
  const parentId = msg.channel.isThread() ? msg.channel.parentId : null
  // Pre-warm the bound channel's agy session in parallel with voice handshake/warmup
  const joinLabel =
    'name' in msg.channel && typeof msg.channel.name === 'string' && msg.channel.name
      ? `#${msg.channel.name}`
      : msg.channelId
  channelLabels.set(msg.channelId, joinLabel)
  sessions.prewarm([msg.channelId], () => joinLabel)

  const res = await voiceManager.join(member, msg.channelId, parentId)
  const sent = await msg.reply(res.message)
  toolbox.noteSent(sent.id)
  return true
}

async function handleVoiceLeave(msg: Message): Promise<boolean> {
  if (!msg.guild) {
    const sent = await msg.reply('Not in a server voice channel.')
    toolbox.noteSent(sent.id)
    return true
  }
  const res = voiceManager.leave(msg.guild.id)
  const sent = await msg.reply(res.message)
  toolbox.noteSent(sent.id)
  return true
}

async function handleVoiceSubcommand(msg: Message, args: string[]): Promise<boolean> {
  const action = (args[0] ?? 'status').toLowerCase()
  if (action === 'join') return await handleVoiceJoin(msg)
  if (action === 'leave' || action === 'disconnect') return await handleVoiceLeave(msg)

  if (action === 'engine') {
    const next = args[1]?.toLowerCase()
    if (next !== 'kokoro' && next !== 'piper') {
      const cur = voiceManager.getEngineSettings()
      const sent = await msg.reply(
        `Usage: \`!agy voice engine <kokoro|piper>\` (current: \`${cur.ttsEngine}\`, voice: \`${cur.ttsVoice}\`).`,
      )
      toolbox.noteSent(sent.id)
      return true
    }
    const updated = voiceManager.updateEngineSettings({ ttsEngine: next as VoiceTtsEngine })
    const sent = await msg.reply(
      `Switched voice TTS engine to \`${updated.ttsEngine}\` (voice: \`${updated.ttsVoice}\`).`,
    )
    toolbox.noteSent(sent.id)
    return true
  }

  if (action === 'voice') {
    const nextVoice = args[1]?.trim()
    if (!nextVoice) {
      const cur = voiceManager.getEngineSettings()
      const sent = await msg.reply(
        `Usage: \`!agy voice voice <name>\` (current: \`${cur.ttsVoice}\` on \`${cur.ttsEngine}\`). ` +
          `Kokoro examples: \`af_heart\`, \`af_bella\`, \`am_michael\`, \`am_fenrir\`, \`bf_emma\`.`,
      )
      toolbox.noteSent(sent.id)
      return true
    }
    const updated = voiceManager.updateEngineSettings({ ttsVoice: nextVoice })
    const sent = await msg.reply(
      `Switched TTS voice to \`${updated.ttsVoice}\` (\`${updated.ttsEngine}\`).`,
    )
    toolbox.noteSent(sent.id)
    return true
  }

  if (action === 'speed') {
    const speed = Number(args[1])
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) {
      const cur = voiceManager.getEngineSettings()
      const sent = await msg.reply(
        `Usage: \`!agy voice speed <0.5-2.0>\` (current: \`${cur.ttsSpeed}\`).`,
      )
      toolbox.noteSent(sent.id)
      return true
    }
    const updated = voiceManager.updateEngineSettings({ ttsSpeed: speed })
    const sent = await msg.reply(`Updated voice TTS speed to \`${updated.ttsSpeed}x\`.`)
    toolbox.noteSent(sent.id)
    return true
  }

  if (action === 'stop' || action === 'quiet') {
    if (!msg.guild || !voiceManager.stopSpeaking(msg.guild.id)) {
      const sent = await msg.reply('Not currently speaking in a voice channel.')
      toolbox.noteSent(sent.id)
      return true
    }
    const sent = await msg.reply('⏹️ Stopped current voice playback.')
    toolbox.noteSent(sent.id)
    return true
  }

  if (action === 'mute' || action === 'pause') {
    if (!msg.guild) {
      const sent = await msg.reply('Not in a server voice channel.')
      toolbox.noteSent(sent.id)
      return true
    }
    const res = voiceManager.setMuted(msg.guild.id, true)
    const sent = await msg.reply(res.message)
    toolbox.noteSent(sent.id)
    return true
  }

  if (action === 'unmute' || action === 'resume') {
    if (!msg.guild) {
      const sent = await msg.reply('Not in a server voice channel.')
      toolbox.noteSent(sent.id)
      return true
    }
    const res = voiceManager.setMuted(msg.guild.id, false)
    const sent = await msg.reply(res.message)
    toolbox.noteSent(sent.id)
    return true
  }

  // Default: status
  const cfg = voiceManager.getEngineSettings()
  const vs = msg.guild ? voiceManager.getStatus(msg.guild.id) : null
  const lines = [
    `**Voice Status** (${voiceManager.enabled ? (vs ? `connected to **${vs.voiceChannelName}**` : 'idle') : 'disabled'})`,
    `- **STT**: \`faster-whisper\` (\`${cfg.sttModel}\`, local CPU int8, cutoff \`${voiceConfig.silenceMs}ms\`)`,
    `- **TTS**: \`${cfg.ttsEngine}\` (voice: \`${cfg.ttsVoice}\`, speed: \`${cfg.ttsSpeed}x\`, live sentence streaming)`,
    vs
      ? `- **Session**: bound to <#${vs.textChannelId}> | listening: ${vs.muted ? 'paused' : 'active'} | speaking: ${vs.speaking ? 'yes' : 'no'} | turns: ${vs.turnsHandled}`
      : `- **Commands**: \`!join\`, \`!leave\`, \`!agy voice engine <kokoro|piper>\`, \`!agy voice voice <name>\`, \`!agy voice stop\`, \`!agy voice mute|unmute\``,
  ]
  const sent = await msg.reply(lines.join('\n'))
  toolbox.noteSent(sent.id)
  return true
}

async function handleCommand(msg: Message, text: string): Promise<boolean> {
  const lower = text.trim().toLowerCase()
  if (lower === '!join' || lower.startsWith('!join ')) {
    return await handleVoiceJoin(msg)
  }
  if (lower === '!leave' || lower.startsWith('!leave ')) {
    return await handleVoiceLeave(msg)
  }
  if (!text.startsWith('!agy')) return false
  const parts = text.slice(4).trim().split(/\s+/).filter(Boolean)
  const sub = (parts[0] ?? 'help').toLowerCase()
  const chatId = msg.channelId

  if (sub === 'join') return await handleVoiceJoin(msg)
  if (sub === 'leave') return await handleVoiceLeave(msg)
  if (sub === 'voice') return await handleVoiceSubcommand(msg, parts.slice(1))

  if (sub === 'help') {
    const sent = await msg.reply(
      [
        '**Antigravity Discord Bridge Commands**',
        '- `!join` / `!leave` — Join or leave your current Discord voice channel (local STT + TTS)',
        '- `!agy voice [status|engine <kokoro|piper>|voice <name>|speed <n>|stop|mute|unmute]` — Manage live voice settings',
        '- `!agy status` — Show conversation ID, CWD, permission mode, voice status, and active subagents',
        '- `!agy workers [all]` (or `!agy subagents`) — List active, queued, and recent subagents',
        '- `!agy reset` (or `!agy new`) — Start a fresh conversation and cancel channel subagents',
        '- `!agy stop [id|all]` — Cancel active turn, a specific subagent ID, or everything (`all`)',
        '- `!agy cwd <path>` — Switch working directory and start a fresh conversation',
        `- \`!agy mode <${VALID_MODES.join('|')}\>\` — Change permission mode for this channel`,
        '- `!agy watch [pr_url|list|unwatch [pr_url]]` — Manage GitHub PR merge auto-archiving for threads',
      ].join('\n'),
    )
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'status') {
    const st = sessions.get(chatId).getStatus()
    const saAll = subagents.getSummary()
    const saChat = subagents.getSummary(chatId)
    const activeLines = saChat.running.map(r => {
      const elapsed = r.startedAt ? Math.max(0, Math.round((Date.now() - r.startedAt) / 1000)) : 0
      const thread = r.threadId ? ` → <#${r.threadId}>` : ''
      const activity = r.currentActivity ? ` — \`${r.currentActivity.slice(0, 60)}\`` : ''
      return `  - \`${r.id}\` **${r.role}** (${elapsed}s, ${r.toolCount} tools)${thread}${activity}`
    })
    const busyDetails = st.busy
      ? [
          st.activeTurnStartedAt
            ? formatDurationShort((Date.now() - st.activeTurnStartedAt) / 1000)
            : null,
          st.lastActivityAt
            ? `last activity ${formatDurationShort((Date.now() - st.lastActivityAt) / 1000)} ago`
            : null,
          st.currentActivity ? `\`${st.currentActivity.slice(0, 60)}\`` : null,
        ]
          .filter(Boolean)
          .join(', ')
      : ''
    const statusHeader = st.running
      ? st.busy
        ? `working${busyDetails ? ` — ${busyDetails}` : ''}`
        : 'idle'
      : 'stopped'
    const sent = await msg.reply(
      [
        `**Status** (${statusHeader})`,
        `- **CWD**: \`${st.cwd}\``,
        `- **Permission mode**: \`${st.permissionMode}\``,
        `- **Model**: coordinator \`${runtime.coordinatorModel ?? runtime.model ?? 'default'}\` (${runtime.coordinatorEffort ?? 'default'}) | subagents \`${runtime.subagentModel ?? runtime.model ?? 'default'}\` (${runtime.subagentEffort ?? 'default'})`,
        `- **Reply streaming**: ${runtime.streamReplies ? `on (${runtime.streamEditIntervalMs}ms)` : 'off'} | **Idle timeout**: ${runtime.idleTimeoutMs > 0 ? formatDurationShort(runtime.idleTimeoutMs / 1000) : 'never'}`,
        `- **Conversation**: \`${st.conversationId ?? 'new'}\``,
        `- **Queued turns**: ${st.queued}`,
        `- **Subagents**: ${runtime.subagentsEnabled ? `${saAll.running.length}/${saAll.maxConcurrent} running (${saChat.running.length} in this chat, ${saAll.queued.length} queued)` : 'disabled'}`,
        ...activeLines,
        runtime.prWatchEnabled && prWatcher.size > 0
          ? `- **PR watches**: ${prWatcher.size} tracked (${prWatcher.getEntries(chatId).length} in this thread)`
          : null,
        msg.guild && voiceManager.getStatus(msg.guild.id)
          ? (() => {
              const vs = voiceManager.getStatus(msg.guild.id)!
              return `- **Voice**: connected to **${vs.voiceChannelName}** (STT \`${vs.sttModel}\`, TTS \`${vs.ttsEngine}/${vs.ttsVoice}\`, ${vs.muted ? 'muted' : 'listening'})`
            })()
          : null,
        authAlerts.isExpired
          ? `- **Auth**: ⚠️ expired — run \`agy\` interactively on the host to sign back in`
          : null,
        st.uptimeSeconds !== undefined ? `- **Process uptime**: ${st.uptimeSeconds}s` : null,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'workers' || sub === 'subagents') {
    const scope = parts[1]?.toLowerCase() === 'all' ? undefined : chatId
    const summary = subagents.list(scope)
    const sent = await msg.reply(`\`\`\`\n${summary.slice(0, 1900)}\n\`\`\``)
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'reset' || sub === 'new') {
    sessions.reset(chatId)
    const cancelled = subagents.cancelForChat(chatId)
    const suffix = cancelled > 0 ? ` Cancelled ${cancelled} background subagent(s).` : ''
    const sent = await msg.reply(
      `Started a fresh Antigravity conversation for this channel.${suffix}`,
    )
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'stop' || sub === 'cancel') {
    const target = parts[1]?.trim()
    if (target && target.toLowerCase() !== 'all') {
      const res = subagents.cancel(target)
      const sent = await msg.reply(res.message)
      toolbox.noteSent(sent.id)
      return true
    }
    const wasBusy = sessions.get(chatId).getStatus().busy
    sessions.get(chatId).stop()
    if (target?.toLowerCase() === 'all') {
      const cancelled = subagents.cancelForChat(chatId)
      const sent = await msg.reply(
        `Stopped the active Antigravity turn and cancelled ${cancelled} subagent(s).`,
      )
      toolbox.noteSent(sent.id)
      return true
    }
    if (msg.channel.isThread()) {
      const threadWorkers = subagents.getActiveForThread(chatId)
      if (threadWorkers.running.length > 0 || threadWorkers.queued.length > 0) {
        const cancelled = subagents.cancelForChat(chatId)
        const parts: string[] = []
        if (wasBusy) parts.push('stopped the active turn')
        if (cancelled > 0) parts.push(`cancelled ${cancelled} active thread worker(s)`)
        const sent = await msg.reply(
          `${parts.length > 0 ? parts.join(' and ').replace(/^./, c => c.toUpperCase()) : 'Stopped'}. Send a new message whenever you're ready to continue.`,
        )
        toolbox.noteSent(sent.id)
        return true
      }
    }
    const stillRunning = subagents.getSummary(chatId).running.length
    const hint =
      stillRunning > 0
        ? ` (${stillRunning} background subagent(s) still running — use \`!agy stop all\` or \`!agy stop <id>\` to cancel them.)`
        : ''
    const sent = await msg.reply(`Stopped the active Antigravity turn.${hint}`)
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'cwd') {
    const rawTarget = parts.slice(1).join(' ')
    if (!rawTarget) {
      const sent = await msg.reply(`Current CWD: \`${sessions.get(chatId).cwd}\``)
      toolbox.noteSent(sent.id)
      return true
    }
    const expanded = rawTarget.startsWith('~/')
      ? join(homedir(), rawTarget.slice(2))
      : rawTarget
    const target = resolve(expanded)
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      const sent = await msg.reply(`Directory does not exist: \`${target}\``)
      toolbox.noteSent(sent.id)
      return true
    }
    sessions.reset(chatId, target)
    const sent = await msg.reply(`Switched CWD to \`${target}\` and started a fresh conversation.`)
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'mode') {
    const mode = parts[1] as PermissionMode | undefined
    if (!mode || !VALID_MODES.includes(mode)) {
      const sent = await msg.reply(
        `Usage: \`!agy mode <${VALID_MODES.join('|')}>\`. Current: \`${sessions.get(chatId).permissionMode}\``,
      )
      toolbox.noteSent(sent.id)
      return true
    }
    const currentCwd = sessions.get(chatId).cwd
    sessions.reset(chatId, currentCwd, mode)
    const sent = await msg.reply(`Switched permission mode to \`${mode}\` (fresh session).`)
    toolbox.noteSent(sent.id)
    return true
  }

  if (sub === 'watch' || sub === 'watches') {
    const arg1 = parts[1]?.trim()
    if (!arg1 || arg1.toLowerCase() === 'list') {
      const scope = arg1?.toLowerCase() === 'list' && parts[2]?.toLowerCase() === 'all'
        ? undefined
        : msg.channel.isThread()
          ? chatId
          : undefined
      const summary = prWatcher.list(scope)
      const sent = await msg.reply(`\`\`\`\n${summary.slice(0, 1900)}\n\`\`\``)
      toolbox.noteSent(sent.id)
      return true
    }
    if (!msg.channel.isThread()) {
      const sent = await msg.reply(
        'Run `!agy watch <pr_url>` or `!agy watch unwatch` inside a Discord thread (or `!agy watch list` from anywhere).',
      )
      toolbox.noteSent(sent.id)
      return true
    }
    if (arg1.toLowerCase() === 'unwatch' || arg1.toLowerCase() === 'remove') {
      const res = prWatcher.untrack(chatId, parts[2])
      const sent = await msg.reply(res.message)
      toolbox.noteSent(sent.id)
      return true
    }
    const res = prWatcher.trackFromUrl(chatId, arg1, {
      parentChannelId: msg.channel.parentId,
      source: 'explicit',
    })
    const sent = await msg.reply(res.message)
    toolbox.noteSent(sent.id)
    return true
  }

  const sent = await msg.reply(`Unknown command \`!agy ${sub}\`. Run \`!agy help\`.`)
  toolbox.noteSent(sent.id)
  return true
}

client.once('clientReady', readyClient => {
  const access = accessStore.load()
  const groupCount = Object.keys(access.groups).length
  connectedBotTag = `${readyClient.user.tag} (${readyClient.user.id})`
  dashboard?.start()
  console.log(`[bridge] Logged in as ${connectedBotTag}`)
  const streamMode = dashboard?.isActive
    ? 'dashboard'
    : runtime.streamLog
      ? runtime.showThinking
        ? 'live+thinking'
        : 'live'
      : 'off'
  const subagentMode = runtime.subagentsEnabled
    ? `on (max ${runtime.maxSubagents}, coord=${runtime.coordinatorModel ?? runtime.model ?? 'default'}/${runtime.coordinatorEffort ?? 'default'}, worker=${runtime.subagentModel ?? runtime.model ?? 'default'}/${runtime.subagentEffort ?? 'default'}, threads=${runtime.subagentThreads}, liveFeed=${runtime.subagentLiveFeed}, liveStatus=${runtime.discordLiveStatus})`
    : 'off'
  const prWatchMode = runtime.prWatchEnabled
    ? `on (webhook${runtime.prWatchIntervalMs > 0 ? `+poll ${Math.round(runtime.prWatchIntervalMs / 1000)}s` : '-only'}, ${prWatcher.size} tracked)`
    : 'off'
  const voiceMode = voiceConfig.enabled
    ? `on (stt=${voiceConfig.sttModel}, tts=${voiceConfig.ttsEngine}/${voiceConfig.ttsVoice})`
    : 'off'
  const replyStreamMode = runtime.streamReplies ? `on (${runtime.streamEditIntervalMs}ms)` : 'off'
  prWatcher.start()
  console.log(
    `[bridge] State: ${stateDir} | CWD: ${runtime.defaultCwd} | Mode: ${runtime.permissionMode} | Subagents: ${subagentMode} | ReplyStream: ${replyStreamMode} | Voice: ${voiceMode} | PRWatch: ${prWatchMode} | Stream: ${streamMode} | Static: ${runtime.staticMode} | Channels: ${groupCount}`,
  )
  console.log(`[bridge] Discord MCP server listening on ${mcpBridge.url}`)
  if (runtime.prewarmSessions) {
    const prewarmTargets = selectPrewarmChannels(access.groups, sessions.getSavedSessions(), {
      explicitChannels: runtime.prewarmChannels,
      maxChannels: runtime.prewarmMaxChannels,
    })
    if (prewarmTargets.length > 0) {
      const warmed = sessions.prewarm(prewarmTargets, chatId => {
        const cached = readyClient.channels.cache.get(chatId)
        const label =
          cached && 'name' in cached && typeof cached.name === 'string' && cached.name
            ? `#${cached.name}`
            : chatId
        channelLabels.set(chatId, label)
        return label
      })
      if (warmed.length > 0) {
        const labels = warmed.map(id => channelLabels.get(id) ?? id).join(', ')
        console.log(`[bridge] Pre-warmed ${warmed.length} session(s): ${labels}`)
      }
    }
  }
  dashboard?.requestRender()
})

client.on('error', err => {
  process.stderr.write(`[bridge] Discord client error: ${err}\n`)
})

client.on('threadUpdate', (_oldThread, newThread) => {
  if (newThread.archived) {
    prWatcher.untrackThread(newThread.id)
  }
})

client.on('threadDelete', thread => {
  prWatcher.untrackThread(thread.id)
})

client.on('voiceStateUpdate', (oldState, newState) => {
  voiceManager.handleVoiceStateUpdate(oldState, newState)
})

client.on('messageCreate', msg => {
  if (msg.type === MessageType.ThreadStarterMessage) return
  if (isPrWebhookCandidate(msg, client.user?.id)) {
    if (
      msg.channel.isThread() &&
      shouldObserveExternalBotThreadMessage(msg, accessStore.load().groups)
    ) {
      prWatcher.observeText(msg.channelId, msg.content, {
        parentChannelId: msg.channel.parentId,
      })
    }
    void prWatcher.handleDiscordMessage(msg).catch(err => {
      process.stderr.write(`[bridge] PR webhook handling failed: ${err}\n`)
    })
    return
  }
  if (msg.author.bot) return
  handleInbound(msg).catch(err => {
    process.stderr.write(`[bridge] handleInbound failed: ${err}\n`)
  })
})

async function handleInbound(msg: Message): Promise<void> {
  const getRef = createRefFetcher(msg)
  const result = await gate(msg, getRef)

  if (result.action === 'drop') {
    if (
      msg.channel.isThread() &&
      shouldObserveUnmentionedThreadMessage(msg, accessStore.load().groups)
    ) {
      prWatcher.observeText(msg.channelId, msg.content, {
        parentChannelId: msg.channel.parentId,
      })
    }
    return
  }

  if (result.action === 'pair') {
    const lead = result.isResend ? 'Still pending' : 'Pairing required'
    try {
      const sent = await msg.reply(
        `${lead} — approve on the host:\n\n` +
          `\`\`\`\nbun run access pair ${result.code}\n\`\`\`\n` +
          `Or in an interactive \`agy\` session (if the plugin is installed):\n` +
          `\`/discord:access pair ${result.code}\``,
      )
      toolbox.noteSent(sent.id)
    } catch (err) {
      process.stderr.write(`[bridge] failed to send pairing code: ${err}\n`)
    }
    return
  }

  const access = result.access
  const botId = client.user?.id

  if (msg.channel.type === ChannelType.DM) {
    toolbox.noteDmChannel(msg.channelId, msg.author.id)
  }

  const cleanedText = botId
    ? msg.content.replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim()
    : msg.content.trim()

  if (await handleCommand(msg, cleanedText)) return
  if (!cleanedText && msg.attachments.size === 0) return

  if (msg.channel.isThread() && cleanedText) {
    prWatcher.observeText(msg.channelId, cleanedText, { parentChannelId: msg.channel.parentId })
  }

  const isDynamicAmbient = result.isDynamicAmbient

  // Ack reaction (fire-and-forget; suppressed for unmentioned ambient messages in dynamic mode)
  if (access.ackReaction && !isDynamicAmbient) {
    void msg.react(access.ackReaction).catch(() => {})
  }

  // Typing indicator loop while agy works (runs in dynamic mode too so users can see the message was received)
  let typingTimer: ReturnType<typeof setInterval> | null = null
  let busyNoticeTimer: ReturnType<typeof setTimeout> | null = null
  let streamer: StreamingReplyController | null = null
  if (isSendable(msg.channel)) {
    void msg.channel.sendTyping().catch(() => {})
    typingTimer = setInterval(() => {
      if (isSendable(msg.channel)) {
        void msg.channel.sendTyping().catch(() => {})
      }
    }, 8000)
  }

  const sendBusyNotice = async (content: string) => {
    const now = Date.now()
    const prev = lastBusyNoticeAt.get(msg.channelId) ?? 0
    if (now - prev < BUSY_NOTICE_COOLDOWN_MS) return
    lastBusyNoticeAt.set(msg.channelId, now)
    try {
      const sent = await msg.reply({
        content,
        allowedMentions: { repliedUser: false, parse: [] },
      })
      toolbox.noteSent(sent.id)
    } catch {}
  }

  try {
    const channelLabel =
      msg.channel.type === ChannelType.DM
        ? 'DM'
        : 'name' in msg.channel && msg.channel.name
          ? `#${msg.channel.name}`
          : msg.channelId
    channelLabels.set(msg.channelId, channelLabel)

    let queueNote: string | undefined

    // If a dedicated-thread subagent worker is still running/queued in this thread,
    // reply immediately with its live status and wait for it to finish so its
    // conversationId is seeded cleanly before running the user's follow-up.
    if (msg.channel.isThread()) {
      const threadWorkers = subagents.getActiveForThread(msg.channelId)
      const activeWorker = threadWorkers.running[0] ?? threadWorkers.queued[0]
      if (activeWorker) {
        const waitStartedAt = Date.now()
        if (!isDynamicAmbient) {
          void sendBusyNotice(formatBusyThreadWorkerNotice(activeWorker, waitStartedAt))
        }
        const waitOutcome = await subagents.waitForThreadWorkers(msg.channelId)
        if (waitOutcome === 'cancelled') {
          return
        }
        const waitedSec = Math.max(0, Math.round((Date.now() - waitStartedAt) / 1000))
        queueNote =
          `[Note: This message was sent while subagent ${activeWorker.id} (${activeWorker.role}) was still working in this thread (waited ${formatDurationShort(waitedSec)}). ` +
          `That run has now finished above. Address any new requests or follow-up questions; if this was only a status check already answered by the finished update, you may output NO_REPLY.]`
      }
    }

    const completedUpdates = subagents.drainCompletedUpdates(msg.channelId)
    const subagentUpdatesBlock = formatCompletedUpdatesBlock(completedUpdates)

    const prompt = await buildInboundPrompt(msg, cleanedText, getRef, {
      responseMode: result.responseMode,
      mentioned: result.mentioned,
      subagentUpdatesBlock: subagentUpdatesBlock || undefined,
      queueNote,
    })
    const modeLabel =
      result.responseMode === 'dynamic'
        ? result.mentioned
          ? 'dynamic, mentioned'
          : 'dynamic'
        : undefined
    const session = sessions.get(msg.channelId)
    const preStatus = session.getStatus()
    if (preStatus.busy && !isDynamicAmbient) {
      const queuePos = preStatus.queued + 1
      const turnAgeMs = preStatus.activeTurnStartedAt
        ? Date.now() - preStatus.activeTurnStartedAt
        : 0
      const notifyBusySession = () => {
        const cur = session.getStatus()
        if (!cur.busy) return
        void sendBusyNotice(formatBusySessionNotice(cur, queuePos))
      }
      if (turnAgeMs >= BUSY_NOTICE_IMMEDIATE_AGE_MS) {
        notifyBusySession()
      } else {
        busyNoticeTimer = setTimeout(() => {
          busyNoticeTimer = null
          notifyBusySession()
        }, BUSY_NOTICE_DELAY_MS)
      }
    }

    if (runtime.streamReplies) {
      const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
      const chunkMode = access.chunkMode ?? 'newline'
      const replyMode = access.replyToMode ?? 'first'
      streamer = new StreamingReplyController({
        chunkLimit: limit,
        chunkMode,
        editIntervalMs: runtime.streamEditIntervalMs,
        sendChunk: async (content, chunkIndex): Promise<StreamedMessageHandle | null> => {
          const shouldReplyTo = replyMode !== 'off' && (replyMode === 'all' || chunkIndex === 0)
          let sent: Message | null = null
          if (shouldReplyTo) {
            sent = await msg.reply({ content, allowedMentions: { repliedUser: false } })
          } else if (isSendable(msg.channel)) {
            sent = (await msg.channel.send(content)) as Message
          }
          if (!sent?.id) return null
          toolbox.noteSent(sent.id)
          const sentRef = sent
          return {
            id: sentRef.id,
            edit: async nextContent => {
              await sentRef.edit({
                content: nextContent,
                allowedMentions: { repliedUser: false },
              })
            },
            delete: async () => {
              await sentRef.delete()
            },
          }
        },
        onError: err => {
          console.warn(`[bridge] Stream reply update warning for ${msg.channelId}:`, err)
        },
      })
    }

    const turnResult = await session.send(
      prompt,
      {
        channelLabel,
        author: msg.author.username,
        preview: cleanedText || (msg.attachments.size > 0 ? '(attachment)' : ''),
        modeLabel,
      },
      {
        onStart: () => {
          if (busyNoticeTimer) {
            clearTimeout(busyNoticeTimer)
            busyNoticeTimer = null
          }
        },
        onTextDelta: streamer
          ? (delta, stepIndex) => streamer!.onTextDelta(delta, stepIndex)
          : undefined,
        onRepliedViaTool: streamer ? () => streamer!.abort() : undefined,
      },
    )

    // Only auto-post final text if the agent did not already send via `reply` and did not opt to stay silent.
    if (
      !shouldSuppressFallbackReply(turnResult, {
        isDynamic: result.responseMode === 'dynamic',
      })
    ) {
      const text = turnResult.response.trim() || '(completed with no text output)'
      if (streamer) {
        const outcome = await streamer.finalize(text)
        if (msg.channel.isThread()) {
          prWatcher.observeText(msg.channelId, text, { parentChannelId: msg.channel.parentId })
        }
        session.logDeliveryOutcome(
          outcome.usedStreaming ? 'streamed to Discord' : 'posted to Discord',
        )
      } else {
        await sendFallbackReply(msg, text, access)
        session.logDeliveryOutcome('posted to Discord')
      }
    } else if (turnResult.repliedViaTool) {
      streamer?.abort()
      session.logDeliveryOutcome('replied via Discord tool')
    } else {
      streamer?.abort()
      session.logDeliveryOutcome('silent (NO_REPLY)', true)
    }
  } catch (err) {
    streamer?.abort()
    const errMsg = err instanceof Error ? err.message : String(err)
    console.error(`[bridge] Error handling message ${msg.id}:`, errMsg)
    if (!isDynamicAmbient) {
      if (isAuthRequiredError(err)) {
        await msg.react('🔐').catch(() => {})
        await sendFallbackReply(
          msg,
          `⚠️ **Antigravity CLI authentication expired.** ${AUTH_RELOGIN_HINT}`,
          access,
        ).catch(() => {})
      } else {
        await msg.react('❌').catch(() => {})
        await sendFallbackReply(
          msg,
          `Error from Antigravity:\n\`\`\`\n${errMsg.slice(0, 1500)}\n\`\`\``,
          access,
        ).catch(() => {})
      }
    }
  } finally {
    streamer?.abort()
    if (busyNoticeTimer) clearTimeout(busyNoticeTimer)
    if (typingTimer) clearInterval(typingTimer)
  }
}

let shuttingDown = false
const shutdownAbort = new AbortController()
function shutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return
  shuttingDown = true
  shutdownAbort.abort()
  dashboard?.stop()
  console.log(`[bridge] Received ${signal}, shutting down...`)
  voiceManager.disposeAll()
  prWatcher.stop()
  discordStatusBoard.dispose()
  subagents.disposeAll()
  sessions.disposeAll()
  mcpBridge.close()
  setTimeout(() => process.exit(exitCode), 2000)
  void Promise.resolve(client.destroy()).finally(() => process.exit(exitCode))
}

process.on('exit', () => dashboard?.stop())
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', err => {
  process.stderr.write(`[bridge] Unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`[bridge] Uncaught exception: ${err}\n`)
})

const discordReachable = await waitForDiscordConnectivity({
  signal: shutdownAbort.signal,
})
if (discordReachable && !shuttingDown) {
  try {
    await client.login(runtime.token)
  } catch (err) {
    process.stderr.write(`[bridge] Discord login failed: ${err}\n`)
    shutdown('LOGIN_FAILED', 1)
  }
}
