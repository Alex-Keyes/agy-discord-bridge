import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { ensureStateDir, getStateDir, getStatePaths } from './config.ts'

export interface GitHubPrRef {
  owner: string
  repo: string
  number: number
  url: string
}

export type TrackedPrSource = 'auto' | 'explicit'

export interface TrackedPrEntry {
  threadId: string
  parentChannelId?: string
  owner: string
  repo: string
  number: number
  url: string
  source: TrackedPrSource
  trackedAt: number
  lastCheckedAt?: number
  consecutiveErrors?: number
}

export type GitHubPrState = 'OPEN' | 'MERGED' | 'CLOSED'

export interface GitHubPrStatus {
  state: GitHubPrState
  mergedAt?: string | null
  closedAt?: string | null
  title?: string
  url?: string
}

export interface PrLookupError extends Error {
  rateLimited?: boolean
  notFound?: boolean
  retryAfterMs?: number
}

export interface ArchiveThreadOutcome {
  alreadyArchived: boolean
}

export interface DiscordWebhookEmbedFieldLike {
  name?: string | null
  value?: string | null
}

export interface DiscordWebhookEmbedLike {
  title?: string | null
  description?: string | null
  url?: string | null
  author?: {
    name?: string | null
    url?: string | null
  } | null
  footer?: {
    text?: string | null
  } | null
  fields?: ReadonlyArray<DiscordWebhookEmbedFieldLike> | null
}

export interface DiscordWebhookMessageLike {
  id?: string
  channelId?: string
  webhookId?: string | null
  author?: {
    id?: string | null
    bot?: boolean
    username?: string | null
  } | null
  content?: string | null
  embeds?: ReadonlyArray<DiscordWebhookEmbedLike> | null
}

export type WebhookPrEventKind = 'merged' | 'closed'

export interface ParsedWebhookPrEvent {
  kind: WebhookPrEventKind
  owner?: string
  repo: string
  number: number
  url?: string
  via: 'embed' | 'push' | 'content'
}

export interface WebhookHandleResult {
  matchedPrs: number
  archivedThreads: string[]
  verifiedPrs: number
}

export interface GitHubPrWatcherDeps {
  stateDir?: string
  enabled?: boolean
  pollIntervalMs?: number
  archiveOnClose?: boolean
  ghBin?: string
  persist?: boolean
  /** Grace window before trackedAt where an already-merged auto-detected PR still triggers archiving. */
  preexistingMergeGraceMs?: number
  now?: () => number
  checkPrStatus?: (ref: GitHubPrRef) => Promise<GitHubPrStatus>
  /** Optional check to defer archiving while active work (e.g. a subagent) is still running for this thread. */
  hasActiveWork?: (threadId: string) => boolean
  archiveThread: (threadId: string, notice: string) => Promise<ArchiveThreadOutcome | void>
  log?: (msg: string) => void
  logError?: (msg: string) => void
}

interface PersistedPrWatchStore {
  version: 1
  entries: TrackedPrEntry[]
}

const GITHUB_PR_URL_RE =
  /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\b/gi

const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_PREEXISTING_GRACE_MS = 10 * 60 * 1000
const MAX_BACKOFF_MS = 15 * 60 * 1000
const MAX_IGNORED_KEYS = 500
const MAX_NOT_FOUND_ERRORS = 3
const MAX_PERMISSION_ERRORS = 3
const MAX_TRANSIENT_ERRORS = 20
const GH_TIMEOUT_MS = 15_000

export function prKey(ref: Pick<GitHubPrRef, 'owner' | 'repo' | 'number'>): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`
}

function entryKey(threadId: string, ref: Pick<GitHubPrRef, 'owner' | 'repo' | 'number'>): string {
  return `${threadId}|${prKey(ref)}`
}

/**
 * Extracts unique GitHub PR references from free-form text (messages, replies, tasks).
 */
export function extractGitHubPrUrls(text: string): GitHubPrRef[] {
  if (!text) return []
  const seen = new Set<string>()
  const refs: GitHubPrRef[] = []

  GITHUB_PR_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = GITHUB_PR_URL_RE.exec(text)) !== null) {
    const owner = match[1]!
    const repo = match[2]!
    const num = Number(match[3]!)
    if (!Number.isInteger(num) || num <= 0) continue
    if (owner === '..' || repo === '..') continue

    const ref: GitHubPrRef = {
      owner,
      repo,
      number: num,
      url: `https://github.com/${owner}/${repo}/pull/${num}`,
    }
    const key = prKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(ref)
  }

  return refs
}

/**
 * Parses a single GitHub PR URL into a canonical GitHubPrRef.
 */
export function parseGitHubPrUrl(input: string): GitHubPrRef | null {
  const refs = extractGitHubPrUrls(input.trim())
  return refs[0] ?? null
}

const GITHUB_REPO_URL_RE =
  /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(?:pull|commit|compare|issues|tree|blob|releases|actions)\b|(?=[/?#\s)"'\]>]|$))/gi

const PUSH_TITLE_RE = /^\[([^\]]+)\]\s+\d+\s+new\s+commits?\b/i

const STANDARD_PR_ACTION_TITLE_RE =
  /^(?:[^A-Za-z0-9\[]*)?(?:\[([^\]]+)\]\s*)?(?:pull\s+request|pr)\s+([^:#\n]+?)(?::\s*(?:#?(\d+)\b)?|\s+#(\d+)\b)/i

const PR_NUMBER_THEN_ACTION_RE =
  /^(?:[^A-Za-z0-9\[]*)?(?:\[([^\]]+)\]\s*)?(?:pull\s+request|pr)\s+#(\d+)\s+(?:was\s+|has\s+been\s+)?([a-z][a-z -]{1,30})/i

const NON_TERMINAL_PR_HEADER_RE =
  /^(?:[^A-Za-z0-9\[]*)?(?:\[[^\]]+\]\s*)?(?:new\s+comment\s+on\s+pull\s+request|commented\s+on\s+pull\s+request|review\s+comment\s+on\s+pull\s+request|pull\s+request\s+review|opened\s+(?:pull\s+request|pr)\b|reopened\s+(?:pull\s+request|pr)\b)/i

const EXPLICIT_MERGE_TEXT_RE =
  /\b(?:pull\s+request\s+(?:#\d+\s+)?(?:was\s+|has\s+been\s+)?merged|merged\s+(?:pull\s+request|pr)\b|pr\s*#?\d+\s+(?:was\s+|has\s+been\s+)?merged|merged\s+by\b|merged\s+\d+\s+commits?\s+into\b|merged\s+into\b|(?:was|has\s+been)\s+merged\b)\b/i

const EXPLICIT_CLOSE_TEXT_RE =
  /\b(?:pull\s+request\s+(?:#\d+\s+)?(?:was\s+|has\s+been\s+)?closed|closed\s+(?:pull\s+request|pr)\b|pr\s*#?\d+\s+(?:was\s+|has\s+been\s+)?closed|closed\s+by\b|(?:was|has\s+been)\s+closed\b)\b/i

const PUSH_MERGE_PR_RE = /\bmerge\s+pull\s+request\s+#(\d+)\b/gi
const PUSH_SQUASH_PR_RE = /\(\s*#(\d+)\s*\)/g

/**
 * Returns true if a Discord message came from a webhook or another bot
 * (never from our own bot user or a human user) and should be inspected
 * for GitHub PR merge/close notifications without triggering AI replies.
 */
export function isPrWebhookCandidate(
  msg: Pick<DiscordWebhookMessageLike, 'webhookId' | 'author'>,
  selfBotId?: string | null,
): boolean {
  if (msg.webhookId) return true
  if (msg.author?.bot && (!selfBotId || msg.author.id !== selfBotId)) return true
  return false
}

/**
 * Returns true if a non-webhook bot message posted in an opted-in thread should
 * be scanned for GitHub PR URLs (skipping merge/close webhook-style events).
 */
export function shouldObserveExternalBotThreadMessage(
  msg: DiscordWebhookMessageLike & {
    channel?: { isThread?: () => boolean; parentId?: string | null } | null
  },
  groups: Readonly<Record<string, unknown>>,
): boolean {
  if (msg.webhookId) return false
  if (!msg.content?.trim()) return false
  if (!msg.channel?.isThread?.()) return false
  const parentId = msg.channel.parentId
  const optedIn = Boolean(
    (parentId && groups[parentId]) || (msg.channelId && groups[msg.channelId]),
  )
  if (!optedIn) return false
  if (parseGitHubWebhookPrEvents(msg).length > 0) return false
  return true
}

/**
 * Returns true if a human message in an opted-in thread that was dropped by
 * mention gating should still be passively scanned for GitHub PR URLs.
 */
export function shouldObserveUnmentionedThreadMessage(
  msg: {
    content?: string | null
    author?: { id?: string | null } | null
    channelId?: string
    channel?: { isThread?: () => boolean; parentId?: string | null } | null
  },
  groups: Readonly<Record<string, { allowFrom?: string[] } | undefined>>,
): boolean {
  const content = msg.content?.trim()
  if (!content || content.startsWith('!agy')) return false
  if (!msg.channel?.isThread?.()) return false
  const policyChannelId = msg.channel.parentId ?? msg.channelId
  if (!policyChannelId) return false
  const policy = groups[policyChannelId]
  if (!policy) return false
  const allowFrom = policy.allowFrom ?? []
  if (allowFrom.length > 0 && (!msg.author?.id || !allowFrom.includes(msg.author.id))) {
    return false
  }
  return true
}

function parseBracketRepoTag(raw: string): { owner?: string; repo: string } | null {
  const beforeBranch = raw.trim().split(':')[0]?.trim() ?? ''
  if (!beforeBranch) return null
  const slashIdx = beforeBranch.indexOf('/')
  if (slashIdx > 0) {
    const owner = beforeBranch.slice(0, slashIdx).trim()
    const repo = beforeBranch.slice(slashIdx + 1).trim()
    if (
      /^[A-Za-z0-9_.-]+$/.test(owner) &&
      /^[A-Za-z0-9_.-]+$/.test(repo) &&
      owner !== '..' &&
      repo !== '..'
    ) {
      return { owner, repo }
    }
    return null
  }
  if (/^[A-Za-z0-9_.-]+$/.test(beforeBranch) && beforeBranch !== '..') {
    return { repo: beforeBranch }
  }
  return null
}

function extractGitHubRepoRef(text: string): { owner: string; repo: string } | null {
  if (!text) return null
  GITHUB_REPO_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = GITHUB_REPO_URL_RE.exec(text)) !== null) {
    const owner = match[1]!
    const repo = match[2]!
    if (owner === '..' || repo === '..') continue
    return { owner, repo }
  }
  return null
}

function classifyHeaderAction(action: string): WebhookPrEventKind | 'ignore' {
  const trimmed = action.trim().toLowerCase()
  if (/\bmerged\b/.test(trimmed)) return 'merged'
  if (/\bclosed\b/.test(trimmed)) return 'closed'
  return 'ignore'
}

function classifyFields(
  fields: ReadonlyArray<DiscordWebhookEmbedFieldLike> | null | undefined,
): WebhookPrEventKind | null {
  if (!fields || fields.length === 0) return null
  let foundClosed = false
  for (const field of fields) {
    const name = (field.name ?? '').trim()
    const value = (field.value ?? '').trim()
    if (!name || !value) continue
    if (/^merged$/i.test(name)) {
      if (/^(?:true|yes|merged|✅)$/i.test(value) || /\bmerged\b/i.test(value)) {
        return 'merged'
      }
      continue
    }
    if (/^(?:status|state|action|event|pr\s*status|pr\s*state)$/i.test(name)) {
      if (/\bmerged\b/i.test(value)) return 'merged'
      if (/\bclosed\b/i.test(value)) foundClosed = true
    }
  }
  return foundClosed ? 'closed' : null
}

function classifyTextHeader(text: string): {
  decision: WebhookPrEventKind | 'ignore' | null
  bracketTag?: string
  prNumber?: number
} {
  if (!text) return { decision: null }

  if (NON_TERMINAL_PR_HEADER_RE.test(text)) {
    return { decision: 'ignore' }
  }

  const stdMatch = STANDARD_PR_ACTION_TITLE_RE.exec(text)
  if (stdMatch) {
    const bracketTag = stdMatch[1]
    const action = stdMatch[2] ?? ''
    const rawNum = stdMatch[3] ?? stdMatch[4]
    const prNumber = rawNum ? Number(rawNum) : undefined
    return {
      decision: classifyHeaderAction(action),
      bracketTag,
      prNumber: prNumber && Number.isInteger(prNumber) && prNumber > 0 ? prNumber : undefined,
    }
  }

  const numFirstMatch = PR_NUMBER_THEN_ACTION_RE.exec(text)
  if (numFirstMatch) {
    const bracketTag = numFirstMatch[1]
    const prNumber = Number(numFirstMatch[2])
    const action = numFirstMatch[3] ?? ''
    return {
      decision: classifyHeaderAction(action),
      bracketTag,
      prNumber: Number.isInteger(prNumber) && prNumber > 0 ? prNumber : undefined,
    }
  }

  return { decision: null }
}

function parseEmbedEvents(embed: DiscordWebhookEmbedLike): ParsedWebhookPrEvent[] {
  const title = (embed.title ?? '').trim()
  const description = (embed.description ?? '').trim()
  const url = (embed.url ?? '').trim()
  const authorName = (embed.author?.name ?? '').trim()
  const footerText = (embed.footer?.text ?? '').trim()
  const fields = embed.fields ?? []
  const fieldText = fields.map(f => `${f.name ?? ''} ${f.value ?? ''}`).join('\n')

  // 1. Discord /github push webhook embeds:
  //    e.g. "[airborne:main] 1 new commit" with "Merge pull request #600 ..." or "... (#600)"
  const pushMatch = PUSH_TITLE_RE.exec(title)
  if (pushMatch) {
    const repoFromUrl =
      extractGitHubRepoRef(url) ?? extractGitHubRepoRef(description) ?? extractGitHubRepoRef(fieldText)
    const repoFromBracket = parseBracketRepoTag(pushMatch[1]!)
    const owner = repoFromUrl?.owner ?? repoFromBracket?.owner
    const repo = repoFromUrl?.repo ?? repoFromBracket?.repo
    if (!repo) return []

    const pushEvents: ParsedWebhookPrEvent[] = []
    const seenPushNums = new Map<number, WebhookPrEventKind>()

    const scanText = `${description}\n${fieldText}`
    PUSH_MERGE_PR_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = PUSH_MERGE_PR_RE.exec(scanText)) !== null) {
      const num = Number(m[1]!)
      if (Number.isInteger(num) && num > 0) {
        seenPushNums.set(num, 'merged')
      }
    }

    PUSH_SQUASH_PR_RE.lastIndex = 0
    while ((m = PUSH_SQUASH_PR_RE.exec(scanText)) !== null) {
      const num = Number(m[1]!)
      if (Number.isInteger(num) && num > 0 && !seenPushNums.has(num)) {
        // Classify squash-style (#N) push commits as 'closed' so the watcher verifies
        // against GitHub before archiving (avoids false positives on non-default branches).
        seenPushNums.set(num, 'closed')
      }
    }

    for (const [number, kind] of seenPushNums) {
      pushEvents.push({
        kind,
        ...(owner ? { owner } : {}),
        repo,
        number,
        ...(owner ? { url: `https://github.com/${owner}/${repo}/pull/${number}` } : {}),
        via: 'push',
      })
    }
    return pushEvents
  }

  // 2. Pull request event embed (official Discord /github webhook or custom GitHub Action / bot).
  const header = classifyTextHeader(title)
  if (header.decision === 'ignore') {
    return []
  }

  const fieldKind = classifyFields(fields)
  const authorMerged = /\bmerged\b/i.test(authorName)
  const authorClosed = !authorMerged && /\bclosed\b/i.test(authorName)

  let kind: WebhookPrEventKind | null = header.decision
  if (kind === 'closed') {
    // Allow structured metadata to upgrade an ambiguous "Pull request closed" header to "merged".
    if (
      fieldKind === 'merged' ||
      authorMerged ||
      EXPLICIT_MERGE_TEXT_RE.test(description) ||
      EXPLICIT_MERGE_TEXT_RE.test(footerText)
    ) {
      kind = 'merged'
    }
  } else if (kind === null) {
    if (
      /^[^A-Za-z0-9]*merged\b/i.test(title) ||
      EXPLICIT_MERGE_TEXT_RE.test(title) ||
      fieldKind === 'merged' ||
      authorMerged ||
      EXPLICIT_MERGE_TEXT_RE.test(description) ||
      EXPLICIT_MERGE_TEXT_RE.test(footerText)
    ) {
      kind = 'merged'
    } else if (
      /^[^A-Za-z0-9]*closed\b/i.test(title) ||
      EXPLICIT_CLOSE_TEXT_RE.test(title) ||
      fieldKind === 'closed' ||
      authorClosed ||
      EXPLICIT_CLOSE_TEXT_RE.test(description) ||
      EXPLICIT_CLOSE_TEXT_RE.test(footerText)
    ) {
      kind = 'closed'
    }
  }

  if (!kind) return []

  // Extract PR references from embed URL / title / description / fields.
  const urlRefs = extractGitHubPrUrls([url, title, description, fieldText].filter(Boolean).join('\n'))
  if (urlRefs.length > 0) {
    return urlRefs.map(ref => ({
      kind,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      url: ref.url,
      via: 'embed' as const,
    }))
  }

  // Fallback when no full PR URL is present: use bracketed repo tag / repo URL + PR number.
  const bracketMatch = title.match(/^[^A-Za-z0-9\[]*\[([^\]]+)\]/)
  const bracketRepo = parseBracketRepoTag(header.bracketTag ?? bracketMatch?.[1] ?? '')
  const urlRepo =
    extractGitHubRepoRef(url) ?? extractGitHubRepoRef(description) ?? extractGitHubRepoRef(fieldText)
  const owner = urlRepo?.owner ?? bracketRepo?.owner
  const repo = urlRepo?.repo ?? bracketRepo?.repo
  const number =
    header.prNumber ??
    (() => {
      const m = `${title}\n${description}`.match(/(?:pull\s+request|pr)?\s*#(\d+)\b/i)
      const n = m ? Number(m[1]) : NaN
      return Number.isInteger(n) && n > 0 ? n : undefined
    })()

  if (!repo || !number) return []

  return [
    {
      kind,
      ...(owner ? { owner } : {}),
      repo,
      number,
      ...(owner ? { url: `https://github.com/${owner}/${repo}/pull/${number}` } : {}),
      via: 'embed',
    },
  ]
}

function parseContentEvents(content: string): ParsedWebhookPrEvent[] {
  const trimmed = content.trim()
  if (!trimmed) return []

  const header = classifyTextHeader(trimmed)
  if (header.decision === 'ignore') return []

  let kind: WebhookPrEventKind | null = header.decision
  if (kind === null) {
    if (EXPLICIT_MERGE_TEXT_RE.test(trimmed)) {
      kind = 'merged'
    } else if (EXPLICIT_CLOSE_TEXT_RE.test(trimmed)) {
      kind = 'closed'
    }
  }
  if (!kind) return []

  const urlRefs = extractGitHubPrUrls(trimmed)
  if (urlRefs.length > 0) {
    return urlRefs.map(ref => ({
      kind,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      url: ref.url,
      via: 'content' as const,
    }))
  }

  const bracketMatch = trimmed.match(/\[([^\]]+)\]/)
  const bracketRepo = parseBracketRepoTag(header.bracketTag ?? bracketMatch?.[1] ?? '')
  const urlRepo = extractGitHubRepoRef(trimmed)
  const inRepoMatch = trimmed.match(/\bin\s+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\b/)
  const owner = urlRepo?.owner ?? bracketRepo?.owner ?? inRepoMatch?.[1]
  const repo = urlRepo?.repo ?? bracketRepo?.repo ?? inRepoMatch?.[2]
  const number =
    header.prNumber ??
    (() => {
      const m = trimmed.match(/#(\d+)\b/)
      const n = m ? Number(m[1]) : NaN
      return Number.isInteger(n) && n > 0 ? n : undefined
    })()

  if (!repo || !number) return []

  return [
    {
      kind,
      ...(owner ? { owner } : {}),
      repo,
      number,
      ...(owner ? { url: `https://github.com/${owner}/${repo}/pull/${number}` } : {}),
      via: 'content',
    },
  ]
}

/**
 * Parses GitHub webhook / bot Discord messages (content + embeds) for PR merge
 * or close notifications.
 */
export function parseGitHubWebhookPrEvents(
  msg: DiscordWebhookMessageLike,
): ParsedWebhookPrEvent[] {
  const raw: ParsedWebhookPrEvent[] = []
  for (const embed of msg.embeds ?? []) {
    if (embed) {
      raw.push(...parseEmbedEvents(embed))
    }
  }
  if (msg.content?.trim()) {
    raw.push(...parseContentEvents(msg.content))
  }
  if (raw.length <= 1) return raw

  // Deduplicate by (owner?/repo#number), preferring events with owner and 'merged' over 'closed'.
  const deduped = new Map<string, ParsedWebhookPrEvent>()
  for (const ev of raw) {
    const repoKey = `${ev.repo.toLowerCase()}#${ev.number}`
    const fullKey = ev.owner ? `${ev.owner.toLowerCase()}/${repoKey}` : repoKey

    // If an owner-qualified entry already exists for the same repo#number, merge into it.
    let targetKey = fullKey
    if (!ev.owner) {
      for (const existingKey of deduped.keys()) {
        if (existingKey === repoKey || existingKey.endsWith(`/${repoKey}`)) {
          targetKey = existingKey
          break
        }
      }
    } else if (deduped.has(repoKey)) {
      const prev = deduped.get(repoKey)!
      deduped.delete(repoKey)
      deduped.set(fullKey, {
        ...ev,
        kind: prev.kind === 'merged' || ev.kind === 'merged' ? 'merged' : 'closed',
      })
      continue
    }

    const existing = deduped.get(targetKey)
    if (!existing) {
      deduped.set(targetKey, ev)
    } else {
      deduped.set(targetKey, {
        ...existing,
        owner: existing.owner ?? ev.owner,
        url: existing.url ?? ev.url,
        kind: existing.kind === 'merged' || ev.kind === 'merged' ? 'merged' : 'closed',
      })
    }
  }

  return [...deduped.values()]
}

function makeLookupError(
  message: string,
  flags?: { rateLimited?: boolean; notFound?: boolean; retryAfterMs?: number },
): PrLookupError {
  const err = new Error(message) as PrLookupError
  if (flags?.rateLimited) err.rateLimited = true
  if (flags?.notFound) err.notFound = true
  if (flags?.retryAfterMs !== undefined) err.retryAfterMs = flags.retryAfterMs
  return err
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

async function fetchPrStatusViaRestApi(ref: GitHubPrRef): Promise<GitHubPrStatus> {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'agy-discord-bridge',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/pulls/${ref.number}`,
    {
      headers,
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    },
  )

  if (res.status === 404) {
    throw makeLookupError(`GitHub PR not found: ${ref.url}`, { notFound: true })
  }

  if (
    res.status === 429 ||
    (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
  ) {
    let retryAfterMs: number | undefined
    const retryAfter = res.headers.get('retry-after')
    const resetHeader = res.headers.get('x-ratelimit-reset')
    if (retryAfter && Number.isFinite(Number(retryAfter))) {
      retryAfterMs = Math.max(1000, Number(retryAfter) * 1000)
    } else if (resetHeader && Number.isFinite(Number(resetHeader))) {
      retryAfterMs = Math.max(1000, Number(resetHeader) * 1000 - Date.now())
    }
    throw makeLookupError(`GitHub API rate limit exceeded (${res.status})`, {
      rateLimited: true,
      retryAfterMs,
    })
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (/rate limit/i.test(body)) {
      throw makeLookupError(`GitHub API rate limit exceeded (${res.status}): ${body.slice(0, 200)}`, {
        rateLimited: true,
      })
    }
    throw makeLookupError(`GitHub API error (${res.status}): ${body.slice(0, 200)}`)
  }

  const data = (await res.json()) as {
    state?: string
    merged?: boolean
    merged_at?: string | null
    closed_at?: string | null
    title?: string
    html_url?: string
  }

  const state: GitHubPrState =
    data.merged === true || Boolean(data.merged_at)
      ? 'MERGED'
      : data.state?.toLowerCase() === 'closed'
        ? 'CLOSED'
        : 'OPEN'

  return {
    state,
    mergedAt: data.merged_at ?? null,
    closedAt: data.closed_at ?? null,
    title: data.title,
    url: data.html_url ?? ref.url,
  }
}

/**
 * Checks PR state via `gh pr view`, falling back to GitHub's REST API if `gh` is unavailable.
 */
export async function checkGitHubPrStatus(
  ref: GitHubPrRef,
  options?: { ghBin?: string; timeoutMs?: number },
): Promise<GitHubPrStatus> {
  const ghBin = options?.ghBin?.trim() || 'gh'
  const timeoutMs = options?.timeoutMs ?? GH_TIMEOUT_MS

  let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  try {
    proc = Bun.spawn(
      [
        ghBin,
        'pr',
        'view',
        String(ref.number),
        '--repo',
        `${ref.owner}/${ref.repo}`,
        '--json',
        'state,mergedAt,closedAt,title,url',
      ],
      {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: process.env,
      },
    )
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return await fetchPrStatusViaRestApi(ref)
    }
    throw err
  }

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill('SIGTERM')
    } catch {}
  }, timeoutMs)

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    if (timedOut) {
      throw makeLookupError(`gh pr view timed out after ${timeoutMs}ms for ${ref.url}`)
    }

    if (exitCode !== 0) {
      const msg = stderr.trim() || stdout.trim() || `gh exited with code ${exitCode}`
      if (/rate limit|secondary rate limit|HTTP 429|HTTP 403.*limit/i.test(msg)) {
        throw makeLookupError(`gh rate limited: ${msg}`, { rateLimited: true })
      }
      if (/Could not resolve to a PullRequest|HTTP 404|not found/i.test(msg)) {
        throw makeLookupError(`PR not found: ${msg}`, { notFound: true })
      }
      throw makeLookupError(`gh pr view failed (${exitCode}): ${msg}`)
    }

    let parsed: {
      state?: string
      mergedAt?: string | null
      closedAt?: string | null
      title?: string
      url?: string
    }
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw makeLookupError(`gh pr view returned invalid JSON for ${ref.url}`)
    }

    const rawState = (parsed.state ?? '').toUpperCase()
    const state: GitHubPrState =
      rawState === 'MERGED' || Boolean(parsed.mergedAt)
        ? 'MERGED'
        : rawState === 'CLOSED'
          ? 'CLOSED'
          : 'OPEN'

    return {
      state,
      mergedAt: parsed.mergedAt ?? null,
      closedAt: parsed.closedAt ?? null,
      title: parsed.title,
      url: parsed.url ?? ref.url,
    }
  } finally {
    clearTimeout(timer)
  }
}

function loadPersistedEntries(stateDir: string): TrackedPrEntry[] {
  ensureStateDir(stateDir)
  const { prWatchesFile } = getStatePaths(stateDir)
  if (!existsSync(prWatchesFile)) return []
  try {
    const raw = readFileSync(prWatchesFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedPrWatchStore>
    if (!Array.isArray(parsed.entries)) return []
    return parsed.entries.filter(
      (e): e is TrackedPrEntry =>
        Boolean(e) &&
        typeof e.threadId === 'string' &&
        typeof e.owner === 'string' &&
        typeof e.repo === 'string' &&
        typeof e.number === 'number' &&
        Number.isInteger(e.number) &&
        e.number > 0 &&
        typeof e.url === 'string' &&
        typeof e.trackedAt === 'number',
    )
  } catch {
    return []
  }
}

function savePersistedEntries(entries: TrackedPrEntry[], stateDir: string): void {
  ensureStateDir(stateDir)
  const { prWatchesFile } = getStatePaths(stateDir)
  const payload: PersistedPrWatchStore = { version: 1, entries }
  const tmp = `${prWatchesFile}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, prWatchesFile)
}

function isDiscordMissingOrNotThreadError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code
  if (code === 10003) return true // Unknown Channel (deleted)
  const msg = err instanceof Error ? err.message : String(err)
  return /not found|not a thread|Unknown Channel/i.test(msg)
}

function isDiscordPermissionError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code
  if (code === 50001 || code === 50013) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /Missing Access|Missing Permissions|Manage Threads/i.test(msg)
}

/**
 * Watches GitHub PRs linked to Discord threads and automatically posts a
 * completion notice and archives the thread once the PR merges (and optionally
 * when closed).
 */
export class GitHubPrWatcher {
  readonly enabled: boolean
  readonly pollIntervalMs: number
  readonly archiveOnClose: boolean

  private readonly stateDir: string
  private readonly persist: boolean
  private readonly preexistingMergeGraceMs: number
  private readonly now: () => number
  private readonly checkPrStatus: (ref: GitHubPrRef) => Promise<GitHubPrStatus>
  private readonly hasActiveWork?: (threadId: string) => boolean
  private readonly archiveThread: (
    threadId: string,
    notice: string,
  ) => Promise<ArchiveThreadOutcome | void>
  private readonly log: (msg: string) => void
  private readonly logError: (msg: string) => void

  private readonly entries = new Map<string, TrackedPrEntry>()
  private readonly ignoredKeys = new Set<string>()
  private readonly archivingThreads = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private polling = false
  private backoffMs = 0
  private backoffUntil = 0

  constructor(deps: GitHubPrWatcherDeps) {
    this.stateDir = deps.stateDir ?? getStateDir()
    this.enabled = deps.enabled ?? true
    this.pollIntervalMs =
      deps.pollIntervalMs === 0
        ? 0
        : Math.max(5_000, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.archiveOnClose = deps.archiveOnClose ?? false
    this.persist = deps.persist ?? true
    this.preexistingMergeGraceMs = deps.preexistingMergeGraceMs ?? DEFAULT_PREEXISTING_GRACE_MS
    this.now = deps.now ?? (() => Date.now())
    this.checkPrStatus =
      deps.checkPrStatus ?? (ref => checkGitHubPrStatus(ref, { ghBin: deps.ghBin }))
    this.hasActiveWork = deps.hasActiveWork
    this.archiveThread = deps.archiveThread
    this.log = deps.log ?? (msg => console.log(`[pr-watcher] ${msg}`))
    this.logError = deps.logError ?? (msg => process.stderr.write(`[pr-watcher] ${msg}\n`))

    if (this.persist) {
      for (const entry of loadPersistedEntries(this.stateDir)) {
        this.entries.set(entryKey(entry.threadId, entry), entry)
      }
    }
  }

  get size(): number {
    return this.entries.size
  }

  getEntries(threadId?: string): TrackedPrEntry[] {
    const all = [...this.entries.values()]
    return threadId ? all.filter(e => e.threadId === threadId) : all
  }

  /**
   * Scans free-form text posted in (or tasked for) a Discord thread and tracks any
   * detected GitHub PR URLs.
   */
  observeText(
    threadId: string,
    text: string,
    options?: { parentChannelId?: string | null; source?: TrackedPrSource },
  ): TrackedPrEntry[] {
    if (!this.enabled || !threadId || !text) return []
    const refs = extractGitHubPrUrls(text)
    if (refs.length === 0) return []

    const added: TrackedPrEntry[] = []
    for (const ref of refs) {
      const entry = this.track(threadId, ref, {
        parentChannelId: options?.parentChannelId,
        source: options?.source ?? 'auto',
      })
      if (entry) added.push(entry)
    }
    return added
  }

  track(
    threadId: string,
    ref: GitHubPrRef,
    options?: { parentChannelId?: string | null; source?: TrackedPrSource },
  ): TrackedPrEntry | null {
    if (!this.enabled || !threadId) return null
    const source: TrackedPrSource = options?.source ?? 'auto'
    const key = entryKey(threadId, ref)

    if (source === 'auto' && this.ignoredKeys.has(key)) {
      return null
    }
    if (source === 'explicit') {
      this.ignoredKeys.delete(key)
    }

    const existing = this.entries.get(key)
    if (existing) {
      if (source === 'explicit' && existing.source !== 'explicit') {
        existing.source = 'explicit'
        existing.consecutiveErrors = 0
        this.save()
      }
      return existing
    }

    const entry: TrackedPrEntry = {
      threadId,
      ...(options?.parentChannelId ? { parentChannelId: options.parentChannelId } : {}),
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      url: ref.url,
      source,
      trackedAt: this.now(),
    }
    this.entries.set(key, entry)
    this.save()
    this.log(`tracking ${ref.owner}/${ref.repo}#${ref.number} for thread ${threadId} (${source})`)
    return entry
  }

  trackFromUrl(
    threadId: string,
    prUrl: string,
    options?: { parentChannelId?: string | null; source?: TrackedPrSource },
  ): { tracked: boolean; message: string; entry?: TrackedPrEntry } {
    if (!this.enabled) {
      return { tracked: false, message: 'GitHub PR watcher is disabled on this bridge.' }
    }
    const ref = parseGitHubPrUrl(prUrl)
    if (!ref) {
      return {
        tracked: false,
        message: `Could not parse a GitHub PR URL from "${prUrl}" (expected https://github.com/<owner>/<repo>/pull/<number>).`,
      }
    }
    const entry = this.track(threadId, ref, {
      parentChannelId: options?.parentChannelId,
      source: options?.source ?? 'explicit',
    })
    if (!entry) {
      return { tracked: false, message: `Could not track ${ref.url} for thread ${threadId}.` }
    }
    return {
      tracked: true,
      entry,
      message: `watching PR #${ref.number} (${ref.owner}/${ref.repo}) for thread ${threadId} — thread will auto-archive once merged.`,
    }
  }

  untrack(threadId: string, prUrl?: string): { removed: number; message: string } {
    if (!threadId) return { removed: 0, message: 'thread_id is required' }

    if (prUrl?.trim()) {
      const ref = parseGitHubPrUrl(prUrl)
      if (!ref) {
        return {
          removed: 0,
          message: `Could not parse a GitHub PR URL from "${prUrl}".`,
        }
      }
      const key = entryKey(threadId, ref)
      if (!this.entries.delete(key)) {
        return {
          removed: 0,
          message: `PR #${ref.number} (${ref.owner}/${ref.repo}) was not being watched for thread ${threadId}.`,
        }
      }
      this.save()
      return {
        removed: 1,
        message: `stopped watching PR #${ref.number} (${ref.owner}/${ref.repo}) for thread ${threadId}.`,
      }
    }

    const removed = this.untrackThread(threadId)
    return {
      removed,
      message:
        removed > 0
          ? `stopped watching ${removed} PR(s) for thread ${threadId}.`
          : `no PRs were being watched for thread ${threadId}.`,
    }
  }

  untrackThread(threadId: string): number {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.threadId === threadId) {
        this.entries.delete(key)
        removed++
      }
    }
    if (removed > 0) {
      this.save()
    }
    return removed
  }

  list(threadId?: string): string {
    const items = this.getEntries(threadId)
    if (items.length === 0) {
      return threadId
        ? `No watched GitHub PRs for thread ${threadId}.`
        : 'No watched GitHub PRs.'
    }
    const lines = [`Watched GitHub PRs (${items.length}):`]
    for (const e of items) {
      lines.push(`- ${e.owner}/${e.repo}#${e.number} → thread ${e.threadId} (${e.source}) ${e.url}`)
    }
    return lines.join('\n')
  }

  start(): void {
    if (!this.enabled || this.timer || this.pollIntervalMs <= 0) return
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, this.pollIntervalMs)
    this.timer.unref?.()
    if (this.entries.size > 0) {
      // Run an initial check shortly after startup without blocking boot.
      setTimeout(() => {
        void this.pollOnce()
      }, 2_000).unref?.()
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * Inspects an inbound Discord webhook or bot message for GitHub PR merge/close
   * notifications. Immediately archives any tracked thread(s) for merged PRs, and
   * immediately verifies ambiguous "Pull request closed" / squash-merge push events
   * against GitHub without waiting for the fallback poll interval.
   */
  async handleDiscordMessage(msg: DiscordWebhookMessageLike): Promise<WebhookHandleResult> {
    const result: WebhookHandleResult = {
      matchedPrs: 0,
      archivedThreads: [],
      verifiedPrs: 0,
    }
    if (!this.enabled || this.entries.size === 0) return result

    const events = parseGitHubWebhookPrEvents(msg)
    if (events.length === 0) return result

    let dirty = false
    try {
      for (const event of events) {
        const matched = this.findEntriesForWebhookEvent(event)
        if (matched.length === 0) continue
        result.matchedPrs++

        if (event.kind === 'merged') {
          for (const { key, entry } of matched) {
            if (!this.entries.has(key)) continue
            this.log(
              `webhook detected merge for ${entry.owner}/${entry.repo}#${entry.number} (${event.via}) for thread ${entry.threadId}`,
            )
            const notice = `✅ PR #${entry.number} merged — archiving thread.`
            const outcome = await this.tryArchiveEntry(key, entry, notice, 'merged')
            if (outcome.dirty) dirty = true
            if (outcome.archived) result.archivedThreads.push(entry.threadId)
          }
          continue
        }

        // event.kind === 'closed': Discord's native /github webhook emits
        // "Pull request closed: #N" for BOTH merged and unmerged PRs (and push
        // events may contain squash-merge "(#N)" commits). Verify immediately with
        // GitHub so merged PRs archive right away while unmerged closes obey archiveOnClose.
        if (this.now() < this.backoffUntil) {
          this.log(
            `webhook saw ${event.owner ? `${event.owner}/` : ''}${event.repo}#${event.number} (${event.via}) during GitHub rate-limit backoff; deferring to fallback poll.`,
          )
          continue
        }

        const byPr = new Map<string, { ref: GitHubPrRef; keys: string[] }>()
        for (const { key, entry } of matched) {
          const pk = prKey(entry)
          const group = byPr.get(pk)
          if (group) {
            group.keys.push(key)
          } else {
            byPr.set(pk, {
              ref: {
                owner: entry.owner,
                repo: entry.repo,
                number: entry.number,
                url: entry.url,
              },
              keys: [key],
            })
          }
        }

        for (const { ref, keys } of byPr.values()) {
          const activeEntries = keys
            .map(k => ({ key: k, entry: this.entries.get(k) }))
            .filter((x): x is { key: string; entry: TrackedPrEntry } => Boolean(x.entry))
          if (activeEntries.length === 0) continue

          result.verifiedPrs++
          let status: GitHubPrStatus
          try {
            status = await this.checkPrStatus(ref)
            this.backoffMs = 0
            this.backoffUntil = 0
          } catch (err) {
            const lookupErr = err as PrLookupError
            if (lookupErr.rateLimited) {
              this.applyRateLimitBackoff(ref, lookupErr)
              break
            }
            const errMsg = lookupErr instanceof Error ? lookupErr.message : String(lookupErr)
            this.logError(
              `webhook verification failed for ${ref.owner}/${ref.repo}#${ref.number} (${event.via}): ${errMsg}`,
            )
            continue
          }

          const applied = await this.applyPrStatus(ref, activeEntries, status, {
            fromWebhook: true,
          })
          if (applied.dirty) dirty = true
          result.archivedThreads.push(...applied.archivedThreads)
        }
      }
    } finally {
      if (dirty) {
        this.save()
      }
    }

    return result
  }

  /**
   * Polls all currently tracked PRs once. Safe to call manually in tests or on interval.
   */
  async pollOnce(): Promise<void> {
    if (!this.enabled || this.polling || this.entries.size === 0) return
    const now = this.now()
    if (now < this.backoffUntil) return

    this.polling = true
    let dirty = false

    try {
      // Group entries by unique PR so multiple threads referencing the same PR trigger only 1 lookup.
      const byPr = new Map<string, { ref: GitHubPrRef; keys: string[] }>()
      for (const [key, entry] of this.entries) {
        const pk = prKey(entry)
        const group = byPr.get(pk)
        if (group) {
          group.keys.push(key)
        } else {
          byPr.set(pk, {
            ref: {
              owner: entry.owner,
              repo: entry.repo,
              number: entry.number,
              url: entry.url,
            },
            keys: [key],
          })
        }
      }

      for (const { ref, keys } of byPr.values()) {
        // Re-check that at least one entry in this group is still tracked (e.g. thread wasn't archived earlier in this tick).
        const activeEntries = keys
          .map(k => ({ key: k, entry: this.entries.get(k) }))
          .filter((x): x is { key: string; entry: TrackedPrEntry } => Boolean(x.entry))
        if (activeEntries.length === 0) continue

        let status: GitHubPrStatus
        try {
          status = await this.checkPrStatus(ref)
          this.backoffMs = 0
          this.backoffUntil = 0
        } catch (err) {
          const lookupErr = err as PrLookupError
          if (lookupErr.rateLimited) {
            this.applyRateLimitBackoff(ref, lookupErr)
            break
          }

          const maxErrors = lookupErr.notFound ? MAX_NOT_FOUND_ERRORS : MAX_TRANSIENT_ERRORS
          const errMsg = lookupErr instanceof Error ? lookupErr.message : String(lookupErr)
          for (const { key, entry } of activeEntries) {
            entry.consecutiveErrors = (entry.consecutiveErrors ?? 0) + 1
            entry.lastCheckedAt = this.now()
            dirty = true
            if (entry.consecutiveErrors >= maxErrors) {
              this.entries.delete(key)
              this.rememberIgnored(key)
              this.logError(
                `stopping watch for ${ref.owner}/${ref.repo}#${ref.number} (thread ${entry.threadId}) after ${entry.consecutiveErrors} error(s): ${errMsg}`,
              )
            }
          }
          continue
        }

        const applied = await this.applyPrStatus(ref, activeEntries, status, {
          fromWebhook: false,
        })
        if (applied.dirty) dirty = true
      }
    } finally {
      if (dirty) {
        this.save()
      }
      this.polling = false
    }
  }

  private findEntriesForWebhookEvent(
    event: ParsedWebhookPrEvent,
  ): Array<{ key: string; entry: TrackedPrEntry }> {
    const targetOwner = event.owner?.toLowerCase()
    const targetRepo = event.repo.toLowerCase()
    const matches: Array<{ key: string; entry: TrackedPrEntry }> = []
    for (const [key, entry] of this.entries) {
      if (entry.number !== event.number) continue
      if (entry.repo.toLowerCase() !== targetRepo) continue
      if (targetOwner && entry.owner.toLowerCase() !== targetOwner) continue
      matches.push({ key, entry })
    }
    return matches
  }

  private applyRateLimitBackoff(ref: GitHubPrRef, lookupErr: PrLookupError): void {
    const baseInterval = this.pollIntervalMs > 0 ? this.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS
    const nextBackoff = lookupErr.retryAfterMs
      ? Math.min(lookupErr.retryAfterMs, MAX_BACKOFF_MS)
      : this.backoffMs > 0
        ? Math.min(this.backoffMs * 2, MAX_BACKOFF_MS)
        : Math.min(Math.max(baseInterval * 2, 120_000), MAX_BACKOFF_MS)
    this.backoffMs = nextBackoff
    this.backoffUntil = this.now() + nextBackoff
    this.logError(
      `GitHub rate limit hit while checking ${ref.owner}/${ref.repo}#${ref.number}; backing off for ${Math.round(nextBackoff / 1000)}s`,
    )
  }

  private async applyPrStatus(
    ref: GitHubPrRef,
    activeEntries: Array<{ key: string; entry: TrackedPrEntry }>,
    status: GitHubPrStatus,
    options?: { fromWebhook?: boolean },
  ): Promise<{ dirty: boolean; archivedThreads: string[] }> {
    const checkedAt = this.now()
    const fromWebhook = options?.fromWebhook ?? false
    let dirty = false
    const archivedThreads: string[] = []

    for (const { key, entry } of activeEntries) {
      if (!this.entries.has(key)) continue
      entry.lastCheckedAt = checkedAt
      if (entry.consecutiveErrors) {
        entry.consecutiveErrors = 0
        dirty = true
      }

      if (status.state === 'OPEN') {
        continue
      }

      if (status.state === 'MERGED') {
        if (!fromWebhook) {
          const mergedAtMs = parseTimestampMs(status.mergedAt)
          if (
            entry.source === 'auto' &&
            mergedAtMs !== null &&
            mergedAtMs < entry.trackedAt - this.preexistingMergeGraceMs
          ) {
            // Historical PR link pasted for reference — do not archive the thread.
            this.entries.delete(key)
            this.rememberIgnored(key)
            dirty = true
            this.log(
              `ignoring already-merged historical PR ${ref.owner}/${ref.repo}#${ref.number} in thread ${entry.threadId}`,
            )
            continue
          }
        }

        const notice = `✅ PR #${entry.number} merged — archiving thread.`
        const outcome = await this.tryArchiveEntry(key, entry, notice, 'merged')
        if (outcome.dirty) dirty = true
        if (outcome.archived) archivedThreads.push(entry.threadId)
        continue
      }

      // status.state === 'CLOSED' (closed without merging)
      if (!this.archiveOnClose) {
        this.entries.delete(key)
        this.rememberIgnored(key)
        dirty = true
        this.log(
          `PR ${ref.owner}/${ref.repo}#${ref.number} closed without merge; stopped watching thread ${entry.threadId}`,
        )
        continue
      }

      if (!fromWebhook) {
        const closedAtMs = parseTimestampMs(status.closedAt)
        if (
          entry.source === 'auto' &&
          closedAtMs !== null &&
          closedAtMs < entry.trackedAt - this.preexistingMergeGraceMs
        ) {
          this.entries.delete(key)
          this.rememberIgnored(key)
          dirty = true
          continue
        }
      }

      const notice = `🚫 PR #${entry.number} closed — archiving thread.`
      const outcome = await this.tryArchiveEntry(key, entry, notice, 'closed')
      if (outcome.dirty) dirty = true
      if (outcome.archived) archivedThreads.push(entry.threadId)
    }

    return { dirty, archivedThreads }
  }

  private getOtherEntriesForThread(threadId: string, excludeKey: string): TrackedPrEntry[] {
    const others: TrackedPrEntry[] = []
    for (const [k, e] of this.entries) {
      if (k !== excludeKey && e.threadId === threadId) {
        others.push(e)
      }
    }
    return others
  }

  private async tryArchiveEntry(
    key: string,
    entry: TrackedPrEntry,
    notice: string,
    finishVerb: 'merged' | 'closed' = 'merged',
  ): Promise<{ dirty: boolean; archived: boolean }> {
    if (this.archivingThreads.has(entry.threadId)) {
      return { dirty: false, archived: false }
    }

    // If other PRs are still tracked on this thread (e.g. rollup thread), untrack
    // only the finished PR and keep the thread open until the last PR finishes.
    const otherEntries = this.getOtherEntriesForThread(entry.threadId, key)
    if (otherEntries.length > 0) {
      this.entries.delete(key)
      this.rememberIgnored(key)
      this.log(
        `PR ${entry.owner}/${entry.repo}#${entry.number} ${finishVerb} in thread ${entry.threadId}, but ${otherEntries.length} other PR(s) remain tracked; keeping thread open.`,
      )
      return { dirty: true, archived: false }
    }

    // Defer archiving while active work (e.g. a running/queued subagent) is still targeting this thread.
    if (this.hasActiveWork?.(entry.threadId)) {
      this.log(
        `PR ${entry.owner}/${entry.repo}#${entry.number} ${finishVerb} in thread ${entry.threadId}, but active work is still running; deferring archive.`,
      )
      return { dirty: false, archived: false }
    }

    this.archivingThreads.add(entry.threadId)
    const threadKeysBeforeArchive: string[] = [key]
    for (const [k, e] of this.entries) {
      if (e.threadId === entry.threadId && k !== key) {
        threadKeysBeforeArchive.push(k)
      }
    }
    try {
      const outcome = await this.archiveThread(entry.threadId, notice)
      // Untrack all PR watches for this thread now that it is archived, and
      // ignore them for auto-detection so reopening the thread and mentioning
      // the same PR URL within preexistingMergeGraceMs does not re-archive in a loop.
      for (const k of threadKeysBeforeArchive) {
        this.entries.delete(k)
        this.rememberIgnored(k)
      }
      for (const [k, e] of this.entries) {
        if (e.threadId === entry.threadId) {
          this.entries.delete(k)
          this.rememberIgnored(k)
        }
      }
      if (outcome?.alreadyArchived) {
        this.log(
          `thread ${entry.threadId} was already archived when ${entry.owner}/${entry.repo}#${entry.number} finished; untracked.`,
        )
      } else {
        this.log(
          `archived thread ${entry.threadId} after ${entry.owner}/${entry.repo}#${entry.number} finished.`,
        )
      }
      return { dirty: true, archived: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isDiscordMissingOrNotThreadError(err)) {
        for (const k of threadKeysBeforeArchive) {
          this.entries.delete(k)
          this.rememberIgnored(k)
        }
        for (const [k, e] of this.entries) {
          if (e.threadId === entry.threadId) {
            this.entries.delete(k)
            this.rememberIgnored(k)
          }
        }
        this.logError(`thread ${entry.threadId} is gone or not a thread; untracked (${msg})`)
        return { dirty: true, archived: false }
      }

      entry.consecutiveErrors = (entry.consecutiveErrors ?? 0) + 1
      const limit = isDiscordPermissionError(err) ? MAX_PERMISSION_ERRORS : MAX_NOT_FOUND_ERRORS
      this.logError(
        `failed to archive thread ${entry.threadId} for ${entry.owner}/${entry.repo}#${entry.number} (attempt ${entry.consecutiveErrors}/${limit}): ${msg}`,
      )
      if (entry.consecutiveErrors >= limit) {
        this.entries.delete(key)
        this.rememberIgnored(key)
      }
      return { dirty: true, archived: false }
    } finally {
      this.archivingThreads.delete(entry.threadId)
    }
  }

  private rememberIgnored(key: string): void {
    this.ignoredKeys.add(key)
    if (this.ignoredKeys.size > MAX_IGNORED_KEYS) {
      const oldest = this.ignoredKeys.values().next().value
      if (oldest) this.ignoredKeys.delete(oldest)
    }
  }

  private save(): void {
    if (!this.persist) return
    try {
      savePersistedEntries([...this.entries.values()], this.stateDir)
    } catch (err) {
      this.logError(`failed to persist pr-watches.json: ${err}`)
    }
  }
}
