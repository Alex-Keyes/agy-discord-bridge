export const AUTH_RELOGIN_HINT =
  'Run `agy` interactively on the host to sign back in — the bridge will automatically recover on the next message.'

/**
 * Thrown when a headless `agy` subprocess reports that OAuth credentials are
 * missing, expired, or require interactive sign-in.
 */
export class AgyAuthRequiredError extends Error {
  readonly isAuthError = true
  readonly detail?: string

  constructor(detail?: string) {
    const base = `Antigravity CLI authentication expired. ${AUTH_RELOGIN_HINT}`
    super(detail ? `${base}\n(${detail})` : base)
    this.name = 'AgyAuthRequiredError'
    this.detail = detail
  }
}

const AUTH_STDERR_PATTERNS: RegExp[] = [
  /Authentication required\b/i,
  /Please visit the URL to log in/i,
  /Waiting for authentication\b/i,
  /paste the authorization code here/i,
  /authentication failed or timed out/i,
  /You are not logged into Antigravity/i,
]

const AUTH_ERROR_PATTERNS: RegExp[] = [
  ...AUTH_STDERR_PATTERNS,
  /\bUNAUTHENTICATED\b/,
  /\binvalid_grant\b/i,
]

/**
 * Returns true when an `agy` stderr line indicates the CLI has entered its
 * interactive OAuth login prompt (which would otherwise hang for 60s headless).
 */
export function isAuthPromptStderrLine(line: string): boolean {
  return AUTH_STDERR_PATTERNS.some(re => re.test(line))
}

/**
 * Returns true when an error message or stderr block indicates an Antigravity
 * authentication failure.
 */
export function isAuthErrorText(text: string): boolean {
  if (!text) return false
  return AUTH_ERROR_PATTERNS.some(re => re.test(text))
}

export function isAuthRequiredError(err: unknown): err is AgyAuthRequiredError {
  return (
    err instanceof AgyAuthRequiredError ||
    (typeof err === 'object' &&
      err !== null &&
      'isAuthError' in err &&
      (err as { isAuthError?: unknown }).isAuthError === true)
  )
}

export const DEFAULT_AUTH_ALERT_COOLDOWN_MS = 15 * 60 * 1000

/**
 * Tracks Antigravity auth health and rate-limits proactive owner notifications
 * so a burst of incoming messages during an outage sends only one alert.
 */
export class AuthAlertTracker {
  private readonly cooldownMs: number
  private expired = false
  private lastAlertAt: number | null = null

  constructor(cooldownMs = DEFAULT_AUTH_ALERT_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs
  }

  get isExpired(): boolean {
    return this.expired
  }

  /**
   * Records an auth failure and returns true if an owner alert should be sent now.
   */
  recordFailure(now = Date.now()): boolean {
    this.expired = true
    if (this.lastAlertAt !== null && now - this.lastAlertAt < this.cooldownMs) {
      return false
    }
    this.lastAlertAt = now
    return true
  }

  /**
   * Clears expired state when any `agy` process authenticates/succeeds.
   * Returns true if transitioning from expired -> healthy.
   */
  markRecovered(): boolean {
    const wasExpired = this.expired
    this.expired = false
    this.lastAlertAt = null
    return wasExpired
  }
}
