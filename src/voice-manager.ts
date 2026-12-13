import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from '@discordjs/voice'
import {
  PermissionFlagsBits,
  type Client,
  type GuildMember,
  type VoiceBasedChannel,
  type VoiceState,
} from 'discord.js'
import { createReadStream, rmSync } from 'fs'
import prism from 'prism-media'
import type { Readable } from 'stream'
import type { AccessConfig, AccessStore, VoiceConfig, VoiceTtsEngine } from './config.ts'
import type { VoiceAudioEngine, VoiceSynthesizeResult } from './voice-engine.ts'
import {
  isLikelyHallucination,
  isVoiceStopCommand,
  prepareTextForSpeech,
  splitIntoSpeechChunks,
} from './voice-speech.ts'

/** 48kHz * 2 channels * 2 bytes/sample = 192,000 bytes/sec */
const PCM_BYTES_PER_SEC = 48_000 * 2 * 2
/** Minimum utterance length (~250ms) to skip mic pops/clicks */
const MIN_UTTERANCE_BYTES = Math.floor(PCM_BYTES_PER_SEC * 0.25)
/** Hard cap (~30s) per single utterance capture to bound memory */
const MAX_UTTERANCE_BYTES = PCM_BYTES_PER_SEC * 30

export interface VoiceSpeechStream {
  /** Enqueue a ready-to-speak sentence/clause for immediate pipelined TTS synthesis and playback. */
  push(text: string): void
  /** Signal that no more chunks will arrive and wait for queued playback to finish. */
  finish(): Promise<void>
  /** Abort playback immediately and discard any remaining chunks. */
  abort(): void
  /** True once at least one non-empty chunk has been pushed. */
  readonly hasChunks: boolean
}

export interface VoiceSpeechStreamOptions {
  trailingSilenceMs?: number
  onFirstAudio?: (info: { ttsDurationMs: number; engine: VoiceTtsEngine }) => void
}

export interface VoiceUtteranceEvent {
  guildId: string
  voiceChannelId: string
  voiceChannelName: string
  textChannelId: string
  parentChannelId?: string | null
  userId: string
  username: string
  transcript: string
  audioDurationSec: number
  sttDurationMs: number
  /** Timestamp (ms) right after STT completed and this turn began. */
  turnStartedAt: number
  /** Creates a live sentence-streaming TTS pipeline bound to this voice guild. */
  createSpeechStream: (options?: VoiceSpeechStreamOptions) => VoiceSpeechStream
}

export interface VoiceUtteranceReply {
  spokenText?: string
  /** Set true when the caller already streamed audio via `evt.createSpeechStream()`. */
  alreadySpoken?: boolean
}

export interface VoiceSessionStatus {
  guildId: string
  voiceChannelId: string
  voiceChannelName: string
  textChannelId: string
  muted: boolean
  speaking: boolean
  listeningUsers: number
  turnsHandled: number
  ttsEngine: VoiceTtsEngine
  ttsVoice: string
  sttModel: string
}

export interface VoiceManagerOptions {
  client: Client
  accessStore: AccessStore
  engine: VoiceAudioEngine
  config: VoiceConfig
  handleUtterance: (event: VoiceUtteranceEvent) => Promise<VoiceUtteranceReply | null>
  postTextNotice?: (chatId: string, text: string) => Promise<void>
}

interface ActiveGuildVoice {
  guildId: string
  voiceChannelId: string
  voiceChannelName: string
  textChannelId: string
  parentChannelId: string | null
  connection: VoiceConnection
  player: AudioPlayer
  activeCaptures: Set<string>
  muted: boolean
  speaking: boolean
  playbackGen: number
  abortPlayback: (() => void) | null
  abortStream?: (() => void) | null
  turnsHandled: number
  aloneTimer: ReturnType<typeof setTimeout> | null
  turnChain: Promise<void>
  destroyed: boolean
}

/**
 * Checks whether a Discord user in a voice channel is allowlisted to interact
 * with agy through the bound text channel.
 */
export function isVoiceUserAllowed(
  access: AccessConfig,
  textChannelId: string,
  parentChannelId: string | null | undefined,
  userId: string,
): boolean {
  if (access.dmPolicy === 'disabled') return false
  if (access.allowFrom.includes(userId)) return true
  const policyKey = parentChannelId ?? textChannelId
  const policy = access.groups[policyKey]
  if (policy && policy.allowFrom.includes(userId)) return true
  return false
}

export class VoiceManager {
  private readonly client: Client
  private readonly accessStore: AccessStore
  private readonly engine: VoiceAudioEngine
  private readonly config: VoiceConfig
  private readonly handleUtterance: (
    event: VoiceUtteranceEvent,
  ) => Promise<VoiceUtteranceReply | null>
  private readonly postTextNotice?: (chatId: string, text: string) => Promise<void>
  private readonly guilds = new Map<string, ActiveGuildVoice>()

  constructor(options: VoiceManagerOptions) {
    this.client = options.client
    this.accessStore = options.accessStore
    this.engine = options.engine
    this.config = options.config
    this.handleUtterance = options.handleUtterance
    this.postTextNotice = options.postTextNotice
  }

  get enabled(): boolean {
    return this.config.enabled
  }

  get activeCount(): number {
    return this.guilds.size
  }

  getStatus(guildId: string): VoiceSessionStatus | null {
    const sess = this.guilds.get(guildId)
    if (!sess) return null
    const engineSettings = this.engine.getSettings()
    return {
      guildId: sess.guildId,
      voiceChannelId: sess.voiceChannelId,
      voiceChannelName: sess.voiceChannelName,
      textChannelId: sess.textChannelId,
      muted: sess.muted,
      speaking: sess.speaking,
      listeningUsers: sess.activeCaptures.size,
      turnsHandled: sess.turnsHandled,
      ttsEngine: engineSettings.ttsEngine,
      ttsVoice: engineSettings.ttsVoice,
      sttModel: engineSettings.sttModel,
    }
  }

  getAllStatuses(): VoiceSessionStatus[] {
    return [...this.guilds.keys()]
      .map(id => this.getStatus(id))
      .filter((s): s is VoiceSessionStatus => s !== null)
  }

  getEngineSettings() {
    return this.engine.getSettings()
  }

  updateEngineSettings(patch: {
    ttsEngine?: VoiceTtsEngine
    ttsVoice?: string
    ttsSpeed?: number
  }) {
    return this.engine.updateSettings(patch)
  }

  async join(
    member: GuildMember,
    textChannelId: string,
    parentChannelId: string | null = null,
  ): Promise<{ ok: boolean; message: string }> {
    if (!this.config.enabled) {
      return { ok: false, message: 'Voice mode is disabled (`AGY_VOICE_ENABLED=false`).' }
    }

    const voiceChannel = member.voice.channel
    if (!voiceChannel) {
      return { ok: false, message: 'Join a voice channel first, then run `!join`.' }
    }

    const me = voiceChannel.guild.members.me
    if (me) {
      const perms = voiceChannel.permissionsFor(me)
      if (!perms?.has(PermissionFlagsBits.Connect)) {
        return {
          ok: false,
          message: `Missing **Connect** permission for voice channel **${voiceChannel.name}**.`,
        }
      }
      if (!perms?.has(PermissionFlagsBits.Speak)) {
        return {
          ok: false,
          message: `Missing **Speak** permission for voice channel **${voiceChannel.name}**.`,
        }
      }
    }

    const guildId = voiceChannel.guild.id
    const existing = this.guilds.get(guildId)
    if (existing && !existing.destroyed) {
      if (existing.voiceChannelId === voiceChannel.id) {
        existing.textChannelId = textChannelId
        existing.parentChannelId = parentChannelId
        return {
          ok: true,
          message: `Already in **${voiceChannel.name}** (transcripts & replies bound to this channel).`,
        }
      }
      this.cleanupSession(guildId, true)
    }

    // Start warming up local STT + TTS in parallel with Discord voice handshake
    const warmupPromise = this.engine.warmup().catch(err => {
      console.error(`[voice:${guildId}] Engine warmup failed:`, err)
      return null
    })

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    })

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000)
    } catch (err) {
      try {
        connection.destroy()
      } catch {}
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        message: `Failed to connect to **${voiceChannel.name}** within 20s: ${msg}`,
      }
    }

    const player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    })
    connection.subscribe(player)

    const session: ActiveGuildVoice = {
      guildId,
      voiceChannelId: voiceChannel.id,
      voiceChannelName: voiceChannel.name,
      textChannelId,
      parentChannelId,
      connection,
      player,
      activeCaptures: new Set(),
      muted: false,
      speaking: false,
      playbackGen: 0,
      abortPlayback: null,
      turnsHandled: 0,
      aloneTimer: null,
      turnChain: Promise.resolve(),
      destroyed: false,
    }

    this.guilds.set(guildId, session)
    this.attachConnectionListeners(session)
    this.attachReceiver(session)

    const warmup = await warmupPromise
    const engineSettings = this.engine.getSettings()
    const readySuffix = warmup
      ? `Local STT (\`${warmup.sttModel}\`) + TTS (\`${warmup.ttsEngine}\` / \`${engineSettings.ttsVoice}\`) ready (${warmup.warmupMs}ms).`
      : `Connected, but local STT/TTS warmup reported an error — check host logs or run \`bun run setup:voice\`.`

    if (warmup) {
      // Friendly brief spoken greeting (fire-and-forget so !join replies immediately)
      void this.speak(guildId, 'Connected and listening. What are we working on?').catch(err => {
        console.error(`[voice:${guildId}] Greeting TTS failed:`, err)
      })
    }

    return {
      ok: true,
      message: `🎙️ Joined **${voiceChannel.name}**! ${readySuffix} Just start talking — use \`!leave\` when done.`,
    }
  }

  leave(guildId: string): { ok: boolean; message: string } {
    const sess = this.guilds.get(guildId)
    if (!sess) {
      return { ok: false, message: 'Not currently connected to a voice channel in this server.' }
    }
    const name = sess.voiceChannelName
    this.cleanupSession(guildId, true)
    return { ok: true, message: `🔇 Left **${name}**.` }
  }

  setMuted(guildId: string, muted: boolean): { ok: boolean; message: string } {
    const sess = this.guilds.get(guildId)
    if (!sess) {
      return { ok: false, message: 'Not currently connected to a voice channel.' }
    }
    sess.muted = muted
    return {
      ok: true,
      message: muted
        ? `⏸️ Paused voice listening in **${sess.voiceChannelName}**. Use \`!agy voice unmute\` to resume.`
        : `🎙️ Resumed voice listening in **${sess.voiceChannelName}**.`,
    }
  }

  stopSpeaking(guildId: string): boolean {
    const sess = this.guilds.get(guildId)
    if (!sess) return false
    sess.playbackGen += 1
    sess.abortStream?.()
    sess.abortStream = null
    sess.abortPlayback?.()
    sess.abortPlayback = null
    try {
      sess.player.stop(true)
    } catch {}
    sess.speaking = false
    return true
  }

  /**
   * Creates a live sentence-by-sentence streaming TTS pipeline for a guild.
   *
   * Chunks pushed while an LLM response is still streaming start synthesizing
   * immediately (pipelined up to 2 chunks ahead of playback) so the first
   * sentence plays as soon as it completes, while subsequent sentences
   * synthesize in parallel with playback.
   */
  createSpeechStream(guildId: string, options?: VoiceSpeechStreamOptions): VoiceSpeechStream {
    const sess = this.guilds.get(guildId)
    if (!sess || sess.destroyed) {
      return {
        push() {},
        async finish() {},
        abort() {},
        get hasChunks() {
          return false
        },
      }
    }

    const trailingSilenceMs = options?.trailingSilenceMs ?? 45
    const maxPrefetchAhead = 2
    const initialGen = sess.playbackGen

    const pendingTexts: string[] = []
    const synthQueue: Array<Promise<VoiceSynthesizeResult>> = []
    let synthStartedCount = 0
    let playCursor = 0
    let started = false
    let ended = false
    let aborted = false
    let hasChunks = false
    let firstAudioNotified = false
    let gen = -1
    let wake: (() => void) | null = null
    let loopPromise: Promise<void> | null = null

    const notify = () => {
      const fn = wake
      wake = null
      fn?.()
    }

    const isInvalid = () => aborted || sess.destroyed || (started && sess.playbackGen !== gen)

    const pumpSynth = () => {
      if (isInvalid()) return
      while (
        synthStartedCount < pendingTexts.length &&
        synthStartedCount - playCursor < maxPrefetchAhead
      ) {
        const chunkText = pendingTexts[synthStartedCount]!
        synthStartedCount += 1
        synthQueue.push(
          this.engine.synthesizeToPcmFile(chunkText, { trailingSilenceMs }),
        )
      }
    }

    const runLoop = async (): Promise<void> => {
      try {
        while (!isInvalid()) {
          pumpSynth()

          if (playCursor < synthQueue.length) {
            const idx = playCursor
            playCursor += 1
            // Immediately kick off next chunk synthesis while awaiting/playing current chunk
            pumpSynth()

            let synth: VoiceSynthesizeResult
            try {
              synth = await synthQueue[idx]!
            } catch (err) {
              console.error(`[voice:${guildId}] TTS synthesis failed:`, err)
              break
            }

            if (isInvalid() || synth.bytes === 0) {
              rmSync(synth.pcmPath, { force: true })
              if (isInvalid()) break
              continue
            }

            if (!firstAudioNotified) {
              firstAudioNotified = true
              try {
                options?.onFirstAudio?.({
                  ttsDurationMs: synth.durationMs,
                  engine: synth.engine,
                })
              } catch {}
            }

            try {
              await this.playPcmFile(sess, synth.pcmPath, gen)
            } finally {
              rmSync(synth.pcmPath, { force: true })
            }
            continue
          }

          if (ended) break

          await new Promise<void>(resolve => {
            wake = resolve
          })
        }
      } finally {
        // Clean up any prefetched temp files that were never played (e.g. on barge-in/abort)
        for (let i = playCursor; i < synthQueue.length; i++) {
          void synthQueue[i]!
            .then(res => {
              rmSync(res.pcmPath, { force: true })
            })
            .catch(() => {})
        }
        if (sess.playbackGen === gen) {
          sess.speaking = false
          sess.abortPlayback = null
          sess.abortStream = null
        }
      }
    }

    const ensureStarted = (): boolean => {
      if (aborted || ended || sess.destroyed) return false
      if (started) return sess.playbackGen === gen
      if (sess.playbackGen !== initialGen) {
        aborted = true
        ended = true
        return false
      }
      // Interrupt any prior speech cleanly and claim this playback generation
      this.stopSpeaking(guildId)
      gen = sess.playbackGen
      sess.speaking = true
      started = true
      sess.abortStream = () => {
        aborted = true
        ended = true
        notify()
      }
      loopPromise = runLoop()
      return true
    }

    return {
      push(text: string): void {
        const clean = text.trim()
        if (!clean || aborted || ended) return
        if (!ensureStarted()) return
        hasChunks = true
        pendingTexts.push(clean)
        pumpSynth()
        notify()
      },
      async finish(): Promise<void> {
        ended = true
        notify()
        if (loopPromise) {
          await loopPromise
        }
      },
      abort(): void {
        aborted = true
        ended = true
        notify()
        if (started && sess.playbackGen === gen) {
          sess.playbackGen += 1
          sess.abortPlayback?.()
          sess.abortPlayback = null
          sess.abortStream = null
          try {
            sess.player.stop(true)
          } catch {}
          sess.speaking = false
        }
      },
      get hasChunks(): boolean {
        return hasChunks
      },
    }
  }

  /**
   * Speaks cleaned text in the guild's active voice channel using sentence-chunked
   * pipelined TTS synthesis (synthesizing chunk N+1 while chunk N plays).
   */
  async speak(guildId: string, rawText: string): Promise<void> {
    const sess = this.guilds.get(guildId)
    if (!sess || sess.destroyed) return

    const speechText = prepareTextForSpeech(rawText, this.config.maxSpeechChars)
    if (!speechText) return

    const chunks = splitIntoSpeechChunks(speechText)
    if (chunks.length === 0) return

    const stream = this.createSpeechStream(guildId, { trailingSilenceMs: 50 })
    for (const chunk of chunks) {
      stream.push(chunk)
    }
    await stream.finish()
  }

  private playPcmFile(sess: ActiveGuildVoice, pcmPath: string, gen: number): Promise<void> {
    return new Promise<void>(resolve => {
      if (sess.destroyed || sess.playbackGen !== gen) {
        resolve()
        return
      }

      const stream = createReadStream(pcmPath)
      const resource = createAudioResource(stream, { inputType: StreamType.Raw })
      let settled = false

      const finish = () => {
        if (settled) return
        settled = true
        sess.player.off(AudioPlayerStatus.Idle, onIdle)
        sess.player.off('error', onError)
        stream.off('error', onError)
        if (sess.abortPlayback === finish) {
          sess.abortPlayback = null
        }
        try {
          stream.destroy()
        } catch {}
        resolve()
      }

      const onIdle = () => finish()
      const onError = (err: Error) => {
        console.error(`[voice:${sess.guildId}] AudioPlayer playback error:`, err.message)
        finish()
      }

      sess.abortPlayback = finish
      sess.player.once(AudioPlayerStatus.Idle, onIdle)
      sess.player.once('error', onError)
      stream.once('error', onError)

      sess.player.play(resource)
    })
  }

  handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    const guildId = newState.guild.id
    const sess = this.guilds.get(guildId)
    if (!sess || sess.destroyed) return

    // Bot itself was disconnected or moved
    if (oldState.id === this.client.user?.id) {
      if (!newState.channelId) {
        this.cleanupSession(guildId, false)
        return
      }
      if (newState.channelId !== sess.voiceChannelId) {
        sess.voiceChannelId = newState.channelId
        sess.voiceChannelName = newState.channel?.name ?? sess.voiceChannelName
      }
    }

    // Check if the bot is now alone in its voice channel
    if (this.config.aloneTimeoutMs <= 0) return
    const ch = newState.guild.channels.cache.get(sess.voiceChannelId) as
      | VoiceBasedChannel
      | undefined
    if (!ch || !('members' in ch)) return

    const humanCount = [...ch.members.values()].filter(m => !m.user.bot).length
    if (humanCount === 0) {
      if (!sess.aloneTimer) {
        sess.aloneTimer = setTimeout(() => {
          sess.aloneTimer = null
          if (sess.destroyed) return
          const name = sess.voiceChannelName
          const textId = sess.textChannelId
          this.cleanupSession(guildId, true)
          void this.postTextNotice?.(
            textId,
            `🔇 Everyone left **${name}** — disconnected from voice.`,
          )
        }, this.config.aloneTimeoutMs)
      }
    } else if (sess.aloneTimer) {
      clearTimeout(sess.aloneTimer)
      sess.aloneTimer = null
    }
  }

  disposeAll(): void {
    for (const guildId of [...this.guilds.keys()]) {
      this.cleanupSession(guildId, true)
    }
    this.engine.dispose()
  }

  private attachConnectionListeners(sess: ActiveGuildVoice): void {
    sess.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (sess.destroyed) return
      try {
        await Promise.race([
          entersState(sess.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(sess.connection, VoiceConnectionStatus.Connecting, 5_000),
        ])
        // Reconnecting automatically
      } catch {
        // Real disconnect
        const textId = sess.textChannelId
        const name = sess.voiceChannelName
        this.cleanupSession(sess.guildId, true)
        void this.postTextNotice?.(textId, `🔇 Disconnected from **${name}**.`)
      }
    })

    sess.connection.on(VoiceConnectionStatus.Destroyed, () => {
      this.cleanupSession(sess.guildId, false)
    })

    sess.connection.on('error', err => {
      console.error(`[voice:${sess.guildId}] VoiceConnection error:`, err)
    })

    sess.player.on('error', err => {
      console.error(`[voice:${sess.guildId}] AudioPlayer error:`, err)
    })
  }

  private attachReceiver(sess: ActiveGuildVoice): void {
    sess.connection.receiver.speaking.on('start', userId => {
      if (sess.destroyed || sess.muted) return
      if (userId === this.client.user?.id) return
      if (sess.activeCaptures.has(userId)) return

      const guild = this.client.guilds.cache.get(sess.guildId)
      const member = guild?.members.cache.get(userId)
      if (member?.user.bot) return

      const access = this.accessStore.load()
      if (!isVoiceUserAllowed(access, sess.textChannelId, sess.parentChannelId, userId)) {
        return
      }

      sess.activeCaptures.add(userId)
      this.captureUserUtterance(sess, userId, member?.user.username)
    })
  }

  private captureUserUtterance(
    sess: ActiveGuildVoice,
    userId: string,
    cachedUsername?: string,
  ): void {
    const opusStream: Readable = sess.connection.receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: this.config.silenceMs,
      },
    })

    const decoder = new prism.opus.Decoder({
      rate: 48_000,
      channels: 2,
      frameSize: 960,
    })

    const chunks: Buffer[] = []
    let totalBytes = 0
    let finished = false

    const finalize = () => {
      if (finished) return
      finished = true
      sess.activeCaptures.delete(userId)
      try {
        opusStream.unpipe(decoder)
      } catch {}

      if (sess.destroyed || totalBytes < MIN_UTTERANCE_BYTES) return
      const pcm = Buffer.concat(chunks, totalBytes)
      this.enqueueUtterance(sess, userId, cachedUsername, pcm)
    }

    opusStream.on('error', err => {
      console.warn(`[voice:${sess.guildId}] Opus receive stream error (${userId}):`, err.message)
      finalize()
    })

    decoder.on('error', err => {
      // Transient Opus decode errors can happen on packet loss / DAVE epoch transitions
      console.warn(`[voice:${sess.guildId}] Opus decode error (${userId}):`, err.message)
      finalize()
    })

    decoder.on('data', (chunk: Buffer) => {
      if (finished || sess.destroyed) return
      chunks.push(chunk)
      totalBytes += chunk.length
      if (totalBytes >= MAX_UTTERANCE_BYTES) {
        opusStream.destroy()
        decoder.end()
      }
    })

    decoder.once('end', finalize)
    decoder.once('close', finalize)
    opusStream.pipe(decoder)
  }

  /**
   * Public helper (also used by unit tests) to process a captured 48kHz stereo PCM buffer
   * through STT -> agy -> TTS playback in serialized per-guild order.
   */
  enqueueUtterance(
    sess: ActiveGuildVoice,
    userId: string,
    cachedUsername: string | undefined,
    pcm48kStereo: Buffer,
  ): void {
    sess.turnChain = sess.turnChain
      .then(() => this.processUtterance(sess, userId, cachedUsername, pcm48kStereo))
      .catch(err => {
        console.error(`[voice:${sess.guildId}] Utterance pipeline error:`, err)
      })
  }

  private async processUtterance(
    sess: ActiveGuildVoice,
    userId: string,
    cachedUsername: string | undefined,
    pcm48kStereo: Buffer,
  ): Promise<void> {
    if (sess.destroyed) return

    const stt = await this.engine.transcribePcm(pcm48kStereo)
    if (sess.destroyed) return

    const transcript = stt.text.trim()
    if (isLikelyHallucination(transcript, stt.audioDurationSec)) {
      return
    }

    // Allow spoken stop command to interrupt ongoing speech without burning an agy turn
    if (sess.speaking && isVoiceStopCommand(transcript)) {
      this.stopSpeaking(sess.guildId)
      return
    }

    // If bot is currently speaking and user spoke a new real utterance, barge in cleanly
    if (sess.speaking) {
      this.stopSpeaking(sess.guildId)
    }

    let username = cachedUsername
    if (!username) {
      try {
        const user = await this.client.users.fetch(userId)
        username = user.username
      } catch {
        username = userId
      }
    }

    const turnStartedAt = Date.now()
    sess.turnsHandled += 1
    console.log(
      `[voice:${sess.guildId}] @${username} (${stt.audioDurationSec.toFixed(1)}s audio, STT ${stt.durationMs}ms): "${transcript}"`,
    )

    const reply = await this.handleUtterance({
      guildId: sess.guildId,
      voiceChannelId: sess.voiceChannelId,
      voiceChannelName: sess.voiceChannelName,
      textChannelId: sess.textChannelId,
      parentChannelId: sess.parentChannelId,
      userId,
      username,
      transcript,
      audioDurationSec: stt.audioDurationSec,
      sttDurationMs: stt.durationMs,
      turnStartedAt,
      createSpeechStream: opts =>
        this.createSpeechStream(sess.guildId, {
          ...opts,
          onFirstAudio: info => {
            const llmPlusTtsMs = Date.now() - turnStartedAt
            const totalAfterSilenceMs = stt.durationMs + llmPlusTtsMs
            console.log(
              `[voice:${sess.guildId}] First audio in ${totalAfterSilenceMs}ms post-silence (STT ${stt.durationMs}ms, LLM+TTS ${llmPlusTtsMs}ms, TTS chunk0 ${info.ttsDurationMs}ms on ${info.engine})`,
            )
            opts?.onFirstAudio?.(info)
          },
        }),
    })

    if (sess.destroyed || reply?.alreadySpoken || !reply?.spokenText?.trim()) return
    await this.speak(sess.guildId, reply.spokenText)
  }

  private cleanupSession(guildId: string, destroyConnection: boolean): void {
    const sess = this.guilds.get(guildId)
    if (!sess) return
    sess.destroyed = true
    this.guilds.delete(guildId)

    if (sess.aloneTimer) {
      clearTimeout(sess.aloneTimer)
      sess.aloneTimer = null
    }

    sess.playbackGen += 1
    sess.abortStream?.()
    sess.abortStream = null
    sess.abortPlayback?.()
    sess.abortPlayback = null

    try {
      sess.player.stop(true)
    } catch {}

    if (destroyConnection) {
      try {
        sess.connection.destroy()
      } catch {}
    }
  }
}
