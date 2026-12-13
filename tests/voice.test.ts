import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AudioPlayerStatus } from '@discordjs/voice'
import {
  AccessStore,
  defaultAccess,
  loadVoiceConfig,
  saveAccessFile,
  type VoiceConfig,
} from '../src/config.ts'
import {
  LocalVoiceEngine,
  type VoiceAudioEngine,
  type VoiceEngineSettings,
  type VoiceSynthesizeResult,
  type VoiceTranscribeResult,
  type VoiceWarmupResult,
} from '../src/voice-engine.ts'
import { isVoiceUserAllowed, VoiceManager } from '../src/voice-manager.ts'
import {
  StreamingSpeechSegmenter,
  buildVoiceInboundPrompt,
  isLikelyHallucination,
  isVoiceStopCommand,
  prepareTextForSpeech,
  splitIntoSpeechChunks,
} from '../src/voice-speech.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-voice-test-'))
  tempDirs.push(dir)
  return dir
}

const savedEnv: Record<string, string | undefined> = {}
function setEnv(key: string, value: string | undefined) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('voice-speech helpers', () => {
  test('prepareTextForSpeech strips markdown, mentions, custom emojis, URLs, and code blocks', () => {
    const md = [
      '## Project Update',
      'The **build** passed in `src/bridge.ts`! <:party:123456> <@987654321>',
      '- See [the PR](https://github.com/Alex-Keyes/agy-discord-bridge/pull/1)',
      '- Raw link: https://example.com/details',
      '```ts',
      'console.log("ignored")',
      '```',
    ].join('\n')

    const clean = prepareTextForSpeech(md)
    expect(clean).not.toContain('**')
    expect(clean).not.toContain('```')
    expect(clean).not.toContain('123456')
    expect(clean).not.toContain('987654321')
    expect(clean).not.toContain('https://')
    expect(clean).toContain('Project Update.')
    expect(clean).toContain('The build passed in src/bridge.ts!')
    expect(clean).toContain('See the PR.')
    expect(clean).toContain('the link in chat')
  })

  test('prepareTextForSpeech returns friendly cue for code-only replies', () => {
    const clean = prepareTextForSpeech('```bash\nbun test\n```')
    expect(clean).toBe('I shared a code snippet in the text channel.')
  })

  test('prepareTextForSpeech truncates long replies at sentence boundary with text channel cue', () => {
    const long =
      'First sentence is clear and concise. Second sentence explains the test status. ' +
      'Third sentence adds lots of extra detail that exceeds the speech budget comfortably.'
    const clean = prepareTextForSpeech(long, 120)
    expect(clean.length).toBeLessThanOrEqual(130)
    expect(clean).toContain('First sentence is clear and concise.')
    expect(clean).toContain('Check the text channel for the full details.')
  })

  test('splitIntoSpeechChunks keeps first chunk concise and preserves all sentences', () => {
    const text =
      'Tests are green. All ninety-nine unit tests passed in two seconds. ' +
      'I also spun up a background worker to review the pull request and check the logs for any warnings. ' +
      'Want me to start on the next task?'
    const chunks = splitIntoSpeechChunks(text, 180)
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0]!.length).toBeLessThanOrEqual(140)
    expect(chunks.join(' ')).toBe(text)
  })

  test('isLikelyHallucination filters noise while keeping valid short phrases', () => {
    expect(isLikelyHallucination('', 1.0)).toBe(true)
    expect(isLikelyHallucination('... !!!', 1.0)).toBe(true)
    expect(isLikelyHallucination('Thanks for watching!', 1.2)).toBe(true)
    expect(isLikelyHallucination('[Music]', 2.0)).toBe(true)
    expect(isLikelyHallucination('you.', 0.8)).toBe(true)

    expect(isLikelyHallucination('Hello', 0.9)).toBe(false)
    expect(isLikelyHallucination('Check project status', 1.5)).toBe(false)
    expect(isLikelyHallucination('Thank you', 1.2)).toBe(false)
  })

  test('isVoiceStopCommand matches explicit stop phrases only', () => {
    expect(isVoiceStopCommand('Stop talking!')).toBe(true)
    expect(isVoiceStopCommand('be quiet.')).toBe(true)
    expect(isVoiceStopCommand('Stop the dev server please')).toBe(false)
  })

  test('buildVoiceInboundPrompt includes voice attributes, hint, and optional subagent updates', () => {
    const prompt = buildVoiceInboundPrompt({
      chatId: 'ch-1',
      textChannelName: 'dev-voice',
      voiceChannelId: 'vc-1',
      voiceChannelName: 'Lounge',
      userId: 'u-1',
      username: 'alex',
      transcript: 'How are the tests looking?',
      timestamp: '2026-12-05T19:00:00.000Z',
      subagentUpdatesBlock: '<subagent_updates>\nDone\n</subagent_updates>',
    })
    expect(prompt).toContain('<subagent_updates>')
    expect(prompt).toContain('source="discord-voice"')
    expect(prompt).toContain('chat_id="ch-1"')
    expect(prompt).toContain('voice_channel="Lounge"')
    expect(prompt).toContain('channel_name="#dev-voice"')
    expect(prompt).toContain('Voice mode:')
    expect(prompt).toContain('How are the tests looking?')
  })
})

describe('voice access control and config', () => {
  test('isVoiceUserAllowed respects allowFrom, channel group policy, thread parent, and disabled mode', () => {
    const access = defaultAccess()
    access.allowFrom = ['owner-1']
    access.groups['chan-1'] = { requireMention: true, allowFrom: ['member-2'] }

    expect(isVoiceUserAllowed(access, 'chan-1', null, 'owner-1')).toBe(true)
    expect(isVoiceUserAllowed(access, 'chan-1', null, 'member-2')).toBe(true)
    expect(isVoiceUserAllowed(access, 'thread-9', 'chan-1', 'member-2')).toBe(true)
    expect(isVoiceUserAllowed(access, 'chan-1', null, 'stranger-3')).toBe(false)

    access.dmPolicy = 'disabled'
    expect(isVoiceUserAllowed(access, 'chan-1', null, 'owner-1')).toBe(false)
  })

  test('loadVoiceConfig applies defaults and parses env overrides cleanly', () => {
    const dir = makeTempDir()
    setEnv('AGY_VOICE_ENABLED', undefined)
    setEnv('AGY_VOICE_TTS_ENGINE', undefined)
    setEnv('AGY_VOICE_TTS_VOICE', undefined)
    setEnv('AGY_VOICE_TTS_SPEED', undefined)
    setEnv('AGY_VOICE_STT_MODEL', undefined)
    setEnv('AGY_VOICE_SILENCE_MS', undefined)

    const defaults = loadVoiceConfig(dir)
    expect(defaults.enabled).toBe(true)
    expect(defaults.sttModel).toBe('base.en')
    expect(defaults.ttsEngine).toBe('piper')
    expect(defaults.ttsVoice).toBe('en_US-lessac-medium')
    expect(defaults.ttsSpeed).toBe(1.1)
    expect(defaults.silenceMs).toBe(550)

    setEnv('AGY_VOICE_TTS_ENGINE', 'kokoro')
    setEnv('AGY_VOICE_STT_MODEL', 'tiny.en')
    setEnv('AGY_VOICE_SILENCE_MS', '1500')
    setEnv('AGY_VOICE_TTS_SPEED', '1.25')
    const custom = loadVoiceConfig(dir)
    expect(custom.ttsEngine).toBe('kokoro')
    expect(custom.ttsVoice).toBe('af_heart')
    expect(custom.sttModel).toBe('tiny.en')
    expect(custom.silenceMs).toBe(1500)
    expect(custom.ttsSpeed).toBe(1.25)
  })
})

describe('LocalVoiceEngine protocol', () => {
  test('communicates with persistent stdio worker for warmup, transcribe, and synthesize', async () => {
    const dir = makeTempDir()
    const fakeWorker = join(dir, 'fake_worker.py')
    writeFileSync(
      fakeWorker,
      [
        'import json, sys',
        'from pathlib import Path',
        'print(json.dumps({"event": "ready"}), flush=True)',
        'for line in sys.stdin:',
        '    req = json.loads(line)',
        '    cmd = req.get("cmd")',
        '    rid = req.get("id")',
        '    if cmd == "warmup":',
        '        print(json.dumps({"id": rid, "ok": True, "result": {"stt_model": "base.en", "tts_engine": req.get("tts_engine", "kokoro"), "warmup_ms": 12}}), flush=True)',
        '    elif cmd == "transcribe":',
        '        size = Path(req["path"]).stat().st_size',
        '        print(json.dumps({"id": rid, "ok": True, "result": {"text": f"heard {size} bytes", "audio_duration_s": 1.5, "duration_ms": 25, "rms": 0.1}}), flush=True)',
        '    elif cmd == "synthesize":',
        '        Path(req["out_path"]).write_bytes(b"\\x00\\x01" * 160)',
        '        print(json.dumps({"id": rid, "ok": True, "result": {"out_path": req["out_path"], "engine": req.get("engine", "kokoro"), "voice": req.get("voice", "af_heart"), "bytes": 320, "audio_duration_s": 0.5, "duration_ms": 15}}), flush=True)',
        '    elif cmd == "shutdown":',
        '        print(json.dumps({"id": rid, "ok": True, "result": {"bye": True}}), flush=True)',
        '        break',
      ].join('\n'),
    )

    const cfg: VoiceConfig = {
      enabled: true,
      pythonBin: 'python3',
      modelsDir: dir,
      sttModel: 'base.en',
      ttsEngine: 'kokoro',
      ttsVoice: 'af_heart',
      ttsSpeed: 1.05,
      silenceMs: 1000,
      maxSpeechChars: 1200,
      aloneTimeoutMs: 60_000,
      cpuThreads: 4,
    }

    const engine = new LocalVoiceEngine(cfg, { workerScript: fakeWorker, tempDir: join(dir, 'tmp') })
    try {
      const warm = await engine.warmup()
      expect(warm).toEqual({ sttModel: 'base.en', ttsEngine: 'kokoro', warmupMs: 12 })

      const stt = await engine.transcribePcm(Buffer.alloc(4096, 1))
      expect(stt.text).toBe('heard 4096 bytes')
      expect(stt.audioDurationSec).toBe(1.5)

      const synth = await engine.synthesizeToPcmFile('Hello world')
      expect(synth.bytes).toBe(320)
      expect(existsSync(synth.pcmPath)).toBe(true)
      rmSync(synth.pcmPath, { force: true })

      const updated = engine.updateSettings({ ttsEngine: 'piper' })
      expect(updated.ttsEngine).toBe('piper')
      expect(updated.ttsVoice).toBe('en_US-lessac-medium')
    } finally {
      engine.dispose()
    }
  })
})

describe('VoiceManager utterance pipeline', () => {
  test('transcribes PCM, calls handleUtterance, synthesizes chunks, and plays them cleanly', async () => {
    const dir = makeTempDir()
    const access = defaultAccess()
    access.allowFrom = ['user-1']
    saveAccessFile(access, dir)

    const synthesizedChunks: string[] = []
    const playedResources: number[] = []

    const fakeEngine: VoiceAudioEngine = {
      async warmup(): Promise<VoiceWarmupResult> {
        return { sttModel: 'base.en', ttsEngine: 'kokoro', warmupMs: 10 }
      },
      async transcribePcm(): Promise<VoiceTranscribeResult> {
        return {
          text: 'How are the tests looking?',
          audioDurationSec: 1.8,
          durationMs: 120,
          rms: 0.12,
        }
      },
      async synthesizeToPcmFile(text: string): Promise<VoiceSynthesizeResult> {
        synthesizedChunks.push(text)
        const pcmPath = join(dir, `chunk-${synthesizedChunks.length}.pcm`)
        writeFileSync(pcmPath, Buffer.alloc(3840))
        return {
          pcmPath,
          engine: 'kokoro',
          voice: 'af_heart',
          bytes: 3840,
          audioDurationSec: 0.02,
          durationMs: 20,
        }
      },
      getSettings(): VoiceEngineSettings {
        return { sttModel: 'base.en', ttsEngine: 'kokoro', ttsVoice: 'af_heart', ttsSpeed: 1.05 }
      },
      updateSettings(patch) {
        return {
          sttModel: 'base.en',
          ttsEngine: patch.ttsEngine ?? 'kokoro',
          ttsVoice: patch.ttsVoice ?? 'af_heart',
          ttsSpeed: patch.ttsSpeed ?? 1.05,
        }
      },
      dispose() {},
    }

    const handledTranscripts: string[] = []
    const fakeClient = {
      user: { id: 'bot-1' },
      users: { fetch: async () => ({ username: 'alex' }) },
      guilds: { cache: new Map() },
    } as unknown as import('discord.js').Client

    const manager = new VoiceManager({
      client: fakeClient,
      accessStore: new AccessStore(dir, false),
      engine: fakeEngine,
      config: loadVoiceConfig(dir),
      handleUtterance: async evt => {
        handledTranscripts.push(evt.transcript)
        return {
          spokenText: 'All tests are passing! Ready for your next task.',
        }
      },
    })

    // Reject join cleanly when member is not in a voice channel
    const joinRes = await manager.join(
      { voice: { channel: null } } as unknown as import('discord.js').GuildMember,
      'text-1',
    )
    expect(joinRes.ok).toBe(false)
    expect(joinRes.message).toContain('Join a voice channel first')

    // Exercise internal utterance -> speak pipeline using a lightweight fake AudioPlayer
    class FakePlayer extends EventEmitter {
      play(_resource: unknown) {
        playedResources.push(1)
        setTimeout(() => this.emit(AudioPlayerStatus.Idle), 5)
      }
      stop() {}
    }

    const fakePlayer = new FakePlayer()
    const fakeSession = {
      guildId: 'guild-1',
      voiceChannelId: 'vc-1',
      voiceChannelName: 'Lounge',
      textChannelId: 'text-1',
      parentChannelId: null,
      connection: { destroy() {} },
      player: fakePlayer,
      activeCaptures: new Set<string>(),
      muted: false,
      speaking: false,
      playbackGen: 0,
      abortPlayback: null,
      turnsHandled: 0,
      aloneTimer: null,
      turnChain: Promise.resolve(),
      destroyed: false,
    }
    ;(manager as unknown as { guilds: Map<string, unknown> }).guilds.set('guild-1', fakeSession)

    manager.enqueueUtterance(fakeSession as never, 'user-1', 'alex', Buffer.alloc(60_000))
    await fakeSession.turnChain

    expect(handledTranscripts).toEqual(['How are the tests looking?'])
    expect(synthesizedChunks).toEqual(['All tests are passing! Ready for your next task.'])
    expect(playedResources.length).toBe(1)
    expect(fakeSession.turnsHandled).toBe(1)
    // Temp PCM files should be cleaned up after playback
    expect(existsSync(join(dir, 'chunk-1.pcm'))).toBe(false)

    const leaveRes = manager.leave('guild-1')
    expect(leaveRes.ok).toBe(true)
    expect(manager.activeCount).toBe(0)
  })

  test('streams sentences to AudioPlayer before LLM turn finishes and cleans up on barge-in', async () => {
    const dir = makeTempDir()
    const access = defaultAccess()
    access.allowFrom = ['user-1']
    saveAccessFile(access, dir)

    const synthesizedChunks: string[] = []
    const playOrder: string[] = []
    let playedFirstBeforeTurnFinished = false
    let turnFinished = false

    const fakeEngine: VoiceAudioEngine = {
      async warmup(): Promise<VoiceWarmupResult> {
        return { sttModel: 'base.en', ttsEngine: 'piper', warmupMs: 5 }
      },
      async transcribePcm(): Promise<VoiceTranscribeResult> {
        return {
          text: 'Give me a quick update',
          audioDurationSec: 1.2,
          durationMs: 90,
          rms: 0.1,
        }
      },
      async synthesizeToPcmFile(text: string): Promise<VoiceSynthesizeResult> {
        synthesizedChunks.push(text)
        const pcmPath = join(dir, `stream-${synthesizedChunks.length}.pcm`)
        writeFileSync(pcmPath, Buffer.alloc(3840))
        return {
          pcmPath,
          engine: 'piper',
          voice: 'en_US-lessac-medium',
          bytes: 3840,
          audioDurationSec: 0.02,
          durationMs: 12,
        }
      },
      getSettings(): VoiceEngineSettings {
        return {
          sttModel: 'base.en',
          ttsEngine: 'piper',
          ttsVoice: 'en_US-lessac-medium',
          ttsSpeed: 1.1,
        }
      },
      updateSettings(patch) {
        return {
          sttModel: 'base.en',
          ttsEngine: patch.ttsEngine ?? 'piper',
          ttsVoice: patch.ttsVoice ?? 'en_US-lessac-medium',
          ttsSpeed: patch.ttsSpeed ?? 1.1,
        }
      },
      dispose() {},
    }

    const fakeClient = {
      user: { id: 'bot-1' },
      users: { fetch: async () => ({ username: 'alex' }) },
      guilds: { cache: new Map() },
    } as unknown as import('discord.js').Client

    class FakePlayer extends EventEmitter {
      play(_resource: unknown) {
        playOrder.push(`chunk-${playOrder.length + 1}`)
        if (playOrder.length === 1 && !turnFinished) {
          playedFirstBeforeTurnFinished = true
        }
        setTimeout(() => this.emit(AudioPlayerStatus.Idle), 10)
      }
      stop() {}
    }

    const fakePlayer = new FakePlayer()
    const manager = new VoiceManager({
      client: fakeClient,
      accessStore: new AccessStore(dir, false),
      engine: fakeEngine,
      config: loadVoiceConfig(dir),
      handleUtterance: async evt => {
        const stream = evt.createSpeechStream()
        const seg = new StreamingSpeechSegmenter()

        // Simulate streaming deltas from agy with delay between sentences
        for (const delta of ['All tests are green. ', 'Starting the build ']) {
          for (const chunk of seg.push(delta)) stream.push(chunk)
        }
        // Wait briefly so chunk 0 synthesizes & starts playing BEFORE turn ends!
        await new Promise(r => setTimeout(r, 40))

        for (const chunk of seg.push('right now.')) stream.push(chunk)
        for (const tail of seg.flush()) stream.push(tail)

        turnFinished = true
        await stream.finish()
        return { alreadySpoken: true }
      },
    })

    const fakeSession = {
      guildId: 'guild-2',
      voiceChannelId: 'vc-2',
      voiceChannelName: 'Lounge',
      textChannelId: 'text-2',
      parentChannelId: null,
      connection: { destroy() {} },
      player: fakePlayer,
      activeCaptures: new Set<string>(),
      muted: false,
      speaking: false,
      playbackGen: 0,
      abortPlayback: null,
      abortStream: null,
      turnsHandled: 0,
      aloneTimer: null,
      turnChain: Promise.resolve(),
      destroyed: false,
    }
    ;(manager as unknown as { guilds: Map<string, unknown> }).guilds.set('guild-2', fakeSession)

    manager.enqueueUtterance(fakeSession as never, 'user-1', 'alex', Buffer.alloc(60_000))
    await fakeSession.turnChain

    expect(playedFirstBeforeTurnFinished).toBe(true)
    expect(synthesizedChunks).toEqual(['All tests are green.', 'Starting the build right now.'])
    expect(playOrder).toEqual(['chunk-1', 'chunk-2'])
    expect(existsSync(join(dir, 'stream-1.pcm'))).toBe(false)
    expect(existsSync(join(dir, 'stream-2.pcm'))).toBe(false)

    // Verify stopSpeaking cleanly aborts an idle-waiting speech stream
    const pendingStream = manager.createSpeechStream('guild-2')
    pendingStream.push('Wait for second sentence.')
    await new Promise(r => setTimeout(r, 25))
    expect(manager.stopSpeaking('guild-2')).toBe(true)
    await pendingStream.finish()
    expect(fakeSession.speaking).toBe(false)
  })
})

describe('StreamingSpeechSegmenter', () => {
  test('emits first complete sentence immediately without splitting filenames or abbreviations', () => {
    const seg = new StreamingSpeechSegmenter()
    expect(seg.push('Dr. Smith fixed src/bridge.ts')).toEqual([])
    expect(seg.push(' today! Next up ')).toEqual(['Dr. Smith fixed src/bridge.ts today!'])
    expect(seg.push('is the deploy.')).toEqual([])
    expect(seg.flush()).toEqual(['Next up is the deploy.'])
  })

  test('splits a long opening sentence on an early clause for low TTFA', () => {
    const seg = new StreamingSpeechSegmenter({ firstClauseMinChars: 45 })
    const out = seg.push('I checked the pull request and the test suite, and everything looks solid ')
    expect(out).toEqual(['I checked the pull request and the test suite,'])
    expect(seg.flush()).toEqual(['and everything looks solid.'])
  })

  test('suppresses NO_REPLY sentinels streamed token-by-token', () => {
    const seg = new StreamingSpeechSegmenter()
    expect(seg.push('NO')).toEqual([])
    expect(seg.push('_REP')).toEqual([])
    expect(seg.push('LY')).toEqual([])
    expect(seg.flush()).toEqual([])
    expect(seg.hasEmitted).toBe(false)
  })

  test('skips fenced code blocks and emits friendly cue for code-only replies', () => {
    const seg1 = new StreamingSpeechSegmenter()
    const a = seg1.push('Here is the snippet:\n```ts\nconst x = 1\n```\nAll ')
    const b = seg1.push('done.')
    const c = seg1.flush()
    expect([...a, ...b, ...c]).toEqual(['Here is the snippet:', 'All done.'])

    const seg2 = new StreamingSpeechSegmenter()
    expect(seg2.push('```bash\nbun test\n```')).toEqual([])
    expect(seg2.flush()).toEqual(['I shared a code snippet in the text channel.'])
  })

  test('enforces maxSpeechChars budget across streamed chunks', () => {
    const seg = new StreamingSpeechSegmenter({ maxSpeechChars: 95 })
    const chunks = [
      ...seg.push('First sentence is crisp and clear. '),
      ...seg.push('Second sentence adds way too many extra details that exceed our spoken budget. '),
      ...seg.push('Third sentence should be ignored.'),
      ...seg.flush(),
    ]
    expect(chunks[0]).toBe('First sentence is crisp and clear.')
    expect(chunks.join(' ')).toContain('Check the text channel for the full details.')
    expect(chunks.join(' ')).not.toContain('Third sentence')
  })
})
