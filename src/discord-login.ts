export const DISCORD_GATEWAY_PROBE_URL = 'https://discord.com/api/v10/gateway'

export interface DiscordConnectivityOptions {
  /** Probe URL used to verify DNS/TLS/API reachability before calling client.login(). */
  probeUrl?: string
  /** Custom probe function (primarily for tests). Should throw when Discord is unreachable. */
  probe?: (signal: AbortSignal) => Promise<void>
  /** Initial backoff delay in milliseconds after the first failed probe. */
  initialDelayMs?: number
  /** Maximum backoff delay in milliseconds between retries. */
  maxDelayMs?: number
  /** Per-probe timeout in milliseconds. */
  probeTimeoutMs?: number
  /** Optional abort signal (e.g., on SIGINT/SIGTERM) to stop waiting immediately. */
  signal?: AbortSignal
  /** Custom sleep function (primarily for tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Logger for retry diagnostics. */
  log?: (message: string) => void
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function defaultProbe(probeUrl: string, signal: AbortSignal): Promise<void> {
  const res = await fetch(probeUrl, {
    method: 'GET',
    signal,
  })
  await res.body?.cancel().catch(() => {})
  if (res.status === 429 || res.status >= 500) {
    throw new Error(`Discord gateway probe returned HTTP ${res.status}`)
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

/**
 * Waits until Discord's API is reachable before calling `client.login()`.
 *
 * `discord.js` permanently destroys a `Client` instance (`client.destroy()`, setting
 * `client.ws.destroyed = true`) whenever `client.login()` throws (such as boot-time
 * `getaddrinfo EAI_AGAIN discord.com` before network/DNS comes up). Probing first
 * avoids destroying the client during transient startup network races.
 *
 * Returns `true` once Discord is reachable, or `false` if aborted before succeeding.
 */
export async function waitForDiscordConnectivity(
  options: DiscordConnectivityOptions = {},
): Promise<boolean> {
  const probeUrl = options.probeUrl ?? DISCORD_GATEWAY_PROBE_URL
  const probe = options.probe ?? (signal => defaultProbe(probeUrl, signal))
  const initialDelayMs = Math.max(10, options.initialDelayMs ?? 1_000)
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 15_000)
  const probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? 5_000)
  const sleep = options.sleep ?? defaultSleep
  const log = options.log ?? (msg => process.stderr.write(`${msg}\n`))
  const { signal } = options

  let attempt = 0
  let delayMs = initialDelayMs

  while (!signal?.aborted) {
    attempt += 1
    const attemptController = new AbortController()
    const onParentAbort = () => attemptController.abort()
    signal?.addEventListener('abort', onParentAbort, { once: true })
    const timeout = setTimeout(() => attemptController.abort(new Error('Discord probe timed out')), probeTimeoutMs)

    try {
      await probe(attemptController.signal)
      if (attempt > 1) {
        log(`[bridge] Discord connectivity established on attempt ${attempt}.`)
      }
      return true
    } catch (err) {
      if (signal?.aborted) return false
      log(
        `[bridge] Discord unreachable (attempt ${attempt}): ${formatError(err)} — retrying in ${Math.round(delayMs / 1000 * 10) / 10}s`,
      )
      await sleep(delayMs, signal)
      delayMs = Math.min(delayMs * 2, maxDelayMs)
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onParentAbort)
    }
  }

  return false
}
