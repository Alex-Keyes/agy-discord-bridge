import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PROJECT_ROOT, type VoiceConfig, type VoiceTtsEngine } from './config.ts'

export interface VoiceWarmupResult {
  sttModel: string
  ttsEngine: VoiceTtsEngine
  warmupMs: number
}

export interface VoiceTranscribeResult {
  text: string
  audioDurationSec: number
  durationMs: number
  rms: number
  language?: string
}

export interface VoiceSynthesizeOptions {
  engine?: VoiceTtsEngine
  voice?: string
  speed?: number
  trailingSilenceMs?: number
}

export interface VoiceSynthesizeResult {
  pcmPath: string
  engine: VoiceTtsEngine
  voice: string
  bytes: number
  audioDurationSec: number
  durationMs: number
}

export interface VoiceEngineSettings {
  sttModel: string
  ttsEngine: VoiceTtsEngine
  ttsVoice: string
  ttsSpeed: number
}

export interface VoiceAudioEngine {
  warmup(): Promise<VoiceWarmupResult>
  transcribePcm(pcm48kStereo: Buffer, language?: string): Promise<VoiceTranscribeResult>
  synthesizeToPcmFile(text: string, opts?: VoiceSynthesizeOptions): Promise<VoiceSynthesizeResult>
  getSettings(): VoiceEngineSettings
  updateSettings(patch: Partial<Omit<VoiceEngineSettings, 'sttModel'>>): VoiceEngineSettings
  dispose(): void
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class LocalVoiceEngine implements VoiceAudioEngine {
  private readonly config: VoiceConfig
  private readonly workerScript: string
  private readonly tempDir: string
  private settings: VoiceEngineSettings

  private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | null = null
  private readyPromise: Promise<void> | null = null
  private resolveReady: (() => void) | null = null
  private rejectReady: ((err: Error) => void) | null = null
  private pending = new Map<string, PendingRequest>()
  private stderrTail: string[] = []
  private reqCounter = 0
  private disposed = false

  constructor(config: VoiceConfig, options?: { workerScript?: string; tempDir?: string }) {
    this.config = config
    this.workerScript = options?.workerScript ?? join(PROJECT_ROOT, 'scripts', 'voice_worker.py')
    this.tempDir =
      options?.tempDir ?? join(tmpdir(), `agy-voice-${process.pid}-${randomUUID().slice(0, 8)}`)
    this.settings = {
      sttModel: config.sttModel,
      ttsEngine: config.ttsEngine,
      ttsVoice: config.ttsVoice,
      ttsSpeed: config.ttsSpeed,
    }
  }

  getSettings(): VoiceEngineSettings {
    return { ...this.settings }
  }

  updateSettings(patch: Partial<Omit<VoiceEngineSettings, 'sttModel'>>): VoiceEngineSettings {
    if (patch.ttsEngine) {
      this.settings.ttsEngine = patch.ttsEngine
      // If user switches engine without specifying a voice, switch to a matching default voice
      if (!patch.ttsVoice) {
        if (patch.ttsEngine === 'piper' && !this.settings.ttsVoice.startsWith('en_')) {
          this.settings.ttsVoice = 'en_US-lessac-medium'
        } else if (patch.ttsEngine === 'kokoro' && this.settings.ttsVoice.startsWith('en_')) {
          this.settings.ttsVoice = 'af_heart'
        }
      }
    }
    if (patch.ttsVoice) {
      this.settings.ttsVoice = patch.ttsVoice
    }
    if (
      typeof patch.ttsSpeed === 'number' &&
      Number.isFinite(patch.ttsSpeed) &&
      patch.ttsSpeed >= 0.5 &&
      patch.ttsSpeed <= 2.0
    ) {
      this.settings.ttsSpeed = patch.ttsSpeed
    }
    return this.getSettings()
  }

  private ensureTempDir(): void {
    mkdirSync(this.tempDir, { recursive: true })
  }

  private async ensureWorker(): Promise<Bun.Subprocess<'pipe', 'pipe', 'pipe'>> {
    if (this.disposed) {
      throw new Error('Voice engine has been disposed')
    }
    if (this.proc && this.readyPromise) {
      await this.readyPromise
      return this.proc
    }

    if (!existsSync(this.workerScript)) {
      throw new Error(`Voice worker script not found: ${this.workerScript}`)
    }

    this.stderrTail = []
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })

    const cmd = [
      this.config.pythonBin,
      this.workerScript,
      '--models-dir',
      this.config.modelsDir,
      '--stt-model',
      this.settings.sttModel,
      '--tts-engine',
      this.settings.ttsEngine,
      '--tts-voice',
      this.settings.ttsVoice,
      '--tts-speed',
      String(this.settings.ttsSpeed),
      '--cpu-threads',
      String(this.config.cpuThreads),
    ]

    const proc = Bun.spawn(cmd, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    })

    this.proc = proc
    void this.readStdout(proc)
    void this.readStderr(proc)
    void this.watchExit(proc)

    const readyTimer = setTimeout(() => {
      if (this.rejectReady) {
        const tail = this.stderrTail.slice(-5).join('\n')
        const err = new Error(
          `Voice worker timed out waiting for ready signal${tail ? `:\n${tail}` : ''}`,
        )
        this.rejectReady(err)
        this.resolveReady = null
        this.rejectReady = null
      }
    }, 20_000)

    try {
      await this.readyPromise
    } finally {
      clearTimeout(readyTimer)
    }

    return proc
  }

  private async readStdout(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx = buffer.indexOf('\n')
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) this.handleLine(line)
          idx = buffer.indexOf('\n')
        }
      }
      if (buffer.trim()) this.handleLine(buffer.trim())
    } catch {
      // Ignore read errors during shutdown
    } finally {
      reader.releaseLock()
    }
  }

  private async readStderr(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx = buffer.indexOf('\n')
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) {
            this.stderrTail.push(line)
            if (this.stderrTail.length > 20) this.stderrTail.shift()
            console.log(line)
          }
          idx = buffer.indexOf('\n')
        }
      }
    } catch {
      // Ignore read errors during shutdown
    } finally {
      reader.releaseLock()
    }
  }

  private async watchExit(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    const exitCode = await proc.exited
    if (this.proc !== proc) return

    this.proc = null
    this.readyPromise = null
    const tail = this.stderrTail.slice(-6).join('\n')
    const err = new Error(
      `Voice worker exited unexpectedly (code ${exitCode}). ` +
        `Run \`bun run setup:voice\` if dependencies/models are not installed.` +
        (tail ? `\n${tail}` : ''),
    )

    if (this.rejectReady) {
      this.rejectReady(err)
      this.resolveReady = null
      this.rejectReady = null
    }

    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer)
      req.reject(err)
      this.pending.delete(id)
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      console.warn(`[voice] Non-JSON worker stdout: ${line.slice(0, 200)}`)
      return
    }

    if (parsed.event === 'ready') {
      this.resolveReady?.()
      this.resolveReady = null
      this.rejectReady = null
      return
    }

    const id = typeof parsed.id === 'string' ? parsed.id : null
    if (!id) return
    const req = this.pending.get(id)
    if (!req) return

    clearTimeout(req.timer)
    this.pending.delete(id)

    if (parsed.ok) {
      req.resolve((parsed.result as Record<string, unknown>) ?? {})
    } else {
      req.reject(new Error(String(parsed.error ?? 'Voice worker command failed')))
    }
  }

  private async sendCommand(
    cmd: string,
    payload: Record<string, unknown>,
    timeoutMs = 45_000,
  ): Promise<Record<string, unknown>> {
    const proc = await this.ensureWorker()
    const id = `v-${++this.reqCounter}`

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Voice worker command "${cmd}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })

      try {
        const line = JSON.stringify({ id, cmd, ...payload }) + '\n'
        proc.stdin.write(line)
        proc.stdin.flush()
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  async warmup(): Promise<VoiceWarmupResult> {
    const res = await this.sendCommand(
      'warmup',
      { tts_engine: this.settings.ttsEngine },
      120_000,
    )
    return {
      sttModel: String(res.stt_model ?? this.settings.sttModel),
      ttsEngine: (res.tts_engine === 'piper' ? 'piper' : 'kokoro') as VoiceTtsEngine,
      warmupMs: Number(res.warmup_ms ?? 0),
    }
  }

  async transcribePcm(pcm48kStereo: Buffer, language = 'en'): Promise<VoiceTranscribeResult> {
    this.ensureTempDir()
    const inPath = join(this.tempDir, `in-${Date.now()}-${randomUUID().slice(0, 8)}.pcm`)
    writeFileSync(inPath, pcm48kStereo)

    try {
      const res = await this.sendCommand(
        'transcribe',
        {
          path: inPath,
          format: 'pcm_s16le_48k_stereo',
          language,
        },
        45_000,
      )
      return {
        text: String(res.text ?? ''),
        audioDurationSec: Number(res.audio_duration_s ?? 0),
        durationMs: Number(res.duration_ms ?? 0),
        rms: Number(res.rms ?? 0),
        language: typeof res.language === 'string' ? res.language : undefined,
      }
    } finally {
      rmSync(inPath, { force: true })
    }
  }

  async synthesizeToPcmFile(
    text: string,
    opts?: VoiceSynthesizeOptions,
  ): Promise<VoiceSynthesizeResult> {
    this.ensureTempDir()
    const outPath = join(this.tempDir, `out-${Date.now()}-${randomUUID().slice(0, 8)}.pcm`)
    const engine = opts?.engine ?? this.settings.ttsEngine
    const voice = opts?.voice ?? this.settings.ttsVoice
    const speed = opts?.speed ?? this.settings.ttsSpeed
    const trailingSilenceMs = opts?.trailingSilenceMs

    try {
      const res = await this.sendCommand(
        'synthesize',
        {
          text,
          out_path: outPath,
          engine,
          voice,
          speed,
          ...(trailingSilenceMs !== undefined ? { trailing_silence_ms: trailingSilenceMs } : {}),
        },
        45_000,
      )
      return {
        pcmPath: String(res.out_path ?? outPath),
        engine: (res.engine === 'piper' ? 'piper' : 'kokoro') as VoiceTtsEngine,
        voice: String(res.voice ?? voice),
        bytes: Number(res.bytes ?? 0),
        audioDurationSec: Number(res.audio_duration_s ?? 0),
        durationMs: Number(res.duration_ms ?? 0),
      }
    } catch (err) {
      rmSync(outPath, { force: true })
      throw err
    }
  }

  dispose(): void {
    this.disposed = true
    const proc = this.proc
    this.proc = null
    this.readyPromise = null
    this.resolveReady = null
    this.rejectReady = null

    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer)
      req.reject(new Error('Voice engine disposed'))
      this.pending.delete(id)
    }

    if (proc) {
      try {
        proc.stdin.write(JSON.stringify({ id: 'shutdown', cmd: 'shutdown' }) + '\n')
        proc.stdin.end()
      } catch {}
      try {
        proc.kill('SIGTERM')
      } catch {}
    }

    try {
      rmSync(this.tempDir, { recursive: true, force: true })
    } catch {}
  }
}
