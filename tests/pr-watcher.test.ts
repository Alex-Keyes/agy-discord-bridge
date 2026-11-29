import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  GitHubPrWatcher,
  type GitHubPrRef,
  type GitHubPrStatus,
  type PrLookupError,
  checkGitHubPrStatus,
  extractGitHubPrUrls,
  isPrWebhookCandidate,
  parseGitHubPrUrl,
  parseGitHubWebhookPrEvents,
  shouldObserveExternalBotThreadMessage,
  shouldObserveUnmentionedThreadMessage,
} from '../src/pr-watcher.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pr-watch-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('GitHub PR URL extraction', () => {
  test('extracts canonical PR refs from markdown, angle brackets, and sub-paths with dedupe', () => {
    const text = [
      'Opened [PR #42](https://github.com/Alex-Keyes/Airborne/pull/42/files?w=1)',
      'Duplicate with comment anchor: <https://github.com/alex-keyes/airborne/pull/42#issuecomment-999>',
      'Also see https://www.github.com/org-1/repo.name/pull/7/checks and http://github.com/a/b/pull/1.',
      'Not a PR: https://github.com/org/repo/issues/99 https://github.com/org/repo/pull/0 https://github.com/org/repo/pull/12abc',
    ].join('\n')

    expect(extractGitHubPrUrls(text)).toEqual([
      {
        owner: 'Alex-Keyes',
        repo: 'Airborne',
        number: 42,
        url: 'https://github.com/Alex-Keyes/Airborne/pull/42',
      },
      {
        owner: 'org-1',
        repo: 'repo.name',
        number: 7,
        url: 'https://github.com/org-1/repo.name/pull/7',
      },
      {
        owner: 'a',
        repo: 'b',
        number: 1,
        url: 'https://github.com/a/b/pull/1',
      },
    ])
  })

  test('parseGitHubPrUrl parses valid PR URLs and returns null for invalid inputs', () => {
    expect(parseGitHubPrUrl('https://github.com/foo/bar/pull/123')).toEqual({
      owner: 'foo',
      repo: 'bar',
      number: 123,
      url: 'https://github.com/foo/bar/pull/123',
    })
    expect(parseGitHubPrUrl('not-a-url')).toBeNull()
  })
})

describe('GitHubPrWatcher', () => {
  test('persists tracked threads across restarts and archives when PR merges', async () => {
    const stateDir = makeTempDir()
    const archived: Array<{ threadId: string; notice: string }> = []
    let currentState: GitHubPrStatus = { state: 'OPEN' }
    let nowMs = 1_750_000_000_000

    const watcher1 = new GitHubPrWatcher({
      stateDir,
      now: () => nowMs,
      checkPrStatus: async () => currentState,
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    const added = watcher1.observeText(
      'thread-101',
      'Opened PR https://github.com/Alex-Keyes/agy-discord-bridge/pull/55 — ready for review!',
      { parentChannelId: 'chan-1' },
    )
    expect(added).toHaveLength(1)
    expect(watcher1.size).toBe(1)

    // Verify persisted on disk
    const watchesFile = join(stateDir, 'pr-watches.json')
    expect(existsSync(watchesFile)).toBe(true)
    const persisted = JSON.parse(readFileSync(watchesFile, 'utf8'))
    expect(persisted.entries).toHaveLength(1)
    expect(persisted.entries[0].threadId).toBe('thread-101')

    // Simulate bridge restart: new watcher loads from stateDir
    const watcher2 = new GitHubPrWatcher({
      stateDir,
      now: () => nowMs,
      checkPrStatus: async () => currentState,
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })
    expect(watcher2.size).toBe(1)

    // First poll: still OPEN -> no archive
    await watcher2.pollOnce()
    expect(archived).toEqual([])
    expect(watcher2.size).toBe(1)

    // PR merges -> notice posted, thread archived, entry removed & persisted
    nowMs += 60_000
    currentState = { state: 'MERGED', mergedAt: new Date(nowMs - 5_000).toISOString() }
    await watcher2.pollOnce()

    expect(archived).toEqual([
      { threadId: 'thread-101', notice: '✅ PR #55 merged — archiving thread.' },
    ])
    expect(watcher2.size).toBe(0)
    const afterPersist = JSON.parse(readFileSync(watchesFile, 'utf8'))
    expect(afterPersist.entries).toHaveLength(0)
  })

  test('ignores old historical merged PR links detected automatically, but archives explicit watches', async () => {
    const stateDir = makeTempDir()
    const archived: Array<{ threadId: string; notice: string }> = []
    const nowMs = 1_750_000_000_000
    const oldMergedAt = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString() // 7 days ago

    const watcher = new GitHubPrWatcher({
      stateDir,
      now: () => nowMs,
      checkPrStatus: async () => ({ state: 'MERGED', mergedAt: oldMergedAt }),
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    // Auto-detected old reference PR -> should NOT archive and should stop tracking
    watcher.observeText('thread-auto', 'Similar to https://github.com/org/repo/pull/10 from last week')
    await watcher.pollOnce()
    expect(archived).toEqual([])
    expect(watcher.size).toBe(0)

    // Re-mentioning the same old PR in auto mode stays ignored
    expect(
      watcher.observeText('thread-auto', 'Again https://github.com/org/repo/pull/10'),
    ).toHaveLength(0)
    expect(watcher.size).toBe(0)

    // Explicit watch_pr DOES archive immediately if already merged
    const res = watcher.trackFromUrl('thread-explicit', 'https://github.com/org/repo/pull/10')
    expect(res.tracked).toBe(true)
    await watcher.pollOnce()
    expect(archived).toEqual([
      { threadId: 'thread-explicit', notice: '✅ PR #10 merged — archiving thread.' },
    ])
    expect(watcher.size).toBe(0)
  })

  test('handles CLOSED without merge according to archiveOnClose setting', async () => {
    const archivedDefault: Array<{ threadId: string; notice: string }> = []
    const nowMs = 1_750_000_000_000

    const watcherDefault = new GitHubPrWatcher({
      persist: false,
      archiveOnClose: false,
      now: () => nowMs,
      checkPrStatus: async () => ({ state: 'CLOSED', closedAt: new Date(nowMs).toISOString() }),
      archiveThread: async (threadId, notice) => {
        archivedDefault.push({ threadId, notice })
      },
      log: () => {},
      logError: () => {},
    })
    watcherDefault.observeText('thread-1', 'https://github.com/org/repo/pull/88')
    await watcherDefault.pollOnce()
    expect(archivedDefault).toEqual([])
    expect(watcherDefault.size).toBe(0)

    const archivedOnClose: Array<{ threadId: string; notice: string }> = []
    const watcherClose = new GitHubPrWatcher({
      persist: false,
      archiveOnClose: true,
      now: () => nowMs,
      checkPrStatus: async () => ({ state: 'CLOSED', closedAt: new Date(nowMs).toISOString() }),
      archiveThread: async (threadId, notice) => {
        archivedOnClose.push({ threadId, notice })
      },
      log: () => {},
      logError: () => {},
    })
    watcherClose.observeText('thread-2', 'https://github.com/org/repo/pull/89')
    await watcherClose.pollOnce()
    expect(archivedOnClose).toEqual([
      { threadId: 'thread-2', notice: '🚫 PR #89 closed — archiving thread.' },
    ])
    expect(watcherClose.size).toBe(0)
  })

  test('deduplicates PR lookups across multiple threads and backs off cleanly on rate limit', async () => {
    let nowMs = 1_750_000_000_000
    const lookups: string[] = []
    let failRateLimit = false

    const watcher = new GitHubPrWatcher({
      persist: false,
      pollIntervalMs: 30_000,
      now: () => nowMs,
      checkPrStatus: async (ref: GitHubPrRef) => {
        lookups.push(`${ref.owner}/${ref.repo}#${ref.number}`)
        if (failRateLimit) {
          const err = new Error('API rate limit exceeded') as PrLookupError
          err.rateLimited = true
          err.retryAfterMs = 120_000
          throw err
        }
        return { state: 'OPEN' }
      },
      archiveThread: async () => {},
      log: () => {},
      logError: () => {},
    })

    // Two threads pointing at same PR #1, plus one thread pointing at PR #2
    watcher.observeText('t1', 'https://github.com/org/repo/pull/1')
    watcher.observeText('t2', 'https://github.com/org/repo/pull/1')
    watcher.observeText('t3', 'https://github.com/org/repo/pull/2')

    await watcher.pollOnce()
    expect(lookups).toEqual(['org/repo#1', 'org/repo#2'])

    // Trigger rate limit on first lookup -> immediately aborts rest of tick
    lookups.length = 0
    failRateLimit = true
    await watcher.pollOnce()
    expect(lookups).toEqual(['org/repo#1'])

    // During backoff window -> pollOnce is a no-op
    lookups.length = 0
    nowMs += 60_000
    await watcher.pollOnce()
    expect(lookups).toEqual([])

    // After backoff expires -> resumes normally
    failRateLimit = false
    nowMs += 65_000
    await watcher.pollOnce()
    expect(lookups).toEqual(['org/repo#1', 'org/repo#2'])
  })

  test('stops tracking after repeated 404 not-found errors', async () => {
    const watcher = new GitHubPrWatcher({
      persist: false,
      checkPrStatus: async () => {
        const err = new Error('HTTP 404 Not Found') as PrLookupError
        err.notFound = true
        throw err
      },
      archiveThread: async () => {},
      log: () => {},
      logError: () => {},
    })

    watcher.observeText('t-404', 'https://github.com/org/repo/pull/999')
    await watcher.pollOnce()
    expect(watcher.size).toBe(1)
    await watcher.pollOnce()
    expect(watcher.size).toBe(1)
    await watcher.pollOnce()
    expect(watcher.size).toBe(0)
  })

  test('checkGitHubPrStatus parses gh CLI output and classifies errors', async () => {
    const dir = makeTempDir()
    const fakeGh = join(dir, 'fake-gh.sh')
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash
if [ "$3" = "42" ]; then
  echo '{"state":"MERGED","mergedAt":"2026-11-29T10:00:00Z","closedAt":"2026-11-29T10:00:00Z","title":"Ship it","url":"https://github.com/o/r/pull/42"}'
  exit 0
elif [ "$3" = "404" ]; then
  echo 'GraphQL: Could not resolve to a PullRequest with the number of 404.' >&2
  exit 1
elif [ "$3" = "429" ]; then
  echo 'HTTP 429: API rate limit exceeded' >&2
  exit 1
fi
`,
    )
    chmodSync(fakeGh, 0o755)

    const ok = await checkGitHubPrStatus(
      { owner: 'o', repo: 'r', number: 42, url: 'https://github.com/o/r/pull/42' },
      { ghBin: fakeGh },
    )
    expect(ok.state).toBe('MERGED')
    expect(ok.mergedAt).toBe('2026-11-29T10:00:00Z')
    expect(ok.title).toBe('Ship it')

    let notFoundErr: PrLookupError | null = null
    try {
      await checkGitHubPrStatus(
        { owner: 'o', repo: 'r', number: 404, url: 'https://github.com/o/r/pull/404' },
        { ghBin: fakeGh },
      )
    } catch (e) {
      notFoundErr = e as PrLookupError
    }
    expect(notFoundErr?.notFound).toBe(true)

    let rateErr: PrLookupError | null = null
    try {
      await checkGitHubPrStatus(
        { owner: 'o', repo: 'r', number: 429, url: 'https://github.com/o/r/pull/429' },
        { ghBin: fakeGh },
      )
    } catch (e) {
      rateErr = e as PrLookupError
    }
    expect(rateErr?.rateLimited).toBe(true)
  })
})

describe('GitHub Discord webhook PR merge detection', () => {
  test('isPrWebhookCandidate selects webhooks and external bots while skipping self and humans', () => {
    expect(isPrWebhookCandidate({ webhookId: 'wh-1', author: { id: 'wh-1', bot: true } }, 'bot-self')).toBe(true)
    expect(isPrWebhookCandidate({ webhookId: null, author: { id: 'other-bot', bot: true } }, 'bot-self')).toBe(true)
    expect(isPrWebhookCandidate({ webhookId: null, author: { id: 'bot-self', bot: true } }, 'bot-self')).toBe(false)
    expect(isPrWebhookCandidate({ webhookId: null, author: { id: 'user-1', bot: false } }, 'bot-self')).toBe(false)
  })

  test('parses official Discord /github pull_request merged and closed embeds', () => {
    const merged = parseGitHubWebhookPrEvents({
      webhookId: 'wh-1',
      author: { bot: true, username: 'GitHub' },
      content: '',
      embeds: [
        {
          title: '[Alex-Keyes/airborne] Pull request merged: #600 Sort vault by airport distance',
          url: 'https://github.com/Alex-Keyes/airborne/pull/600',
          author: { name: 'Alex-Keyes', url: 'https://github.com/Alex-Keyes' },
        },
      ],
    })
    expect(merged).toEqual([
      {
        kind: 'merged',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 600,
        url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        via: 'embed',
      },
    ])

    const closed = parseGitHubWebhookPrEvents({
      webhookId: 'wh-1',
      author: { bot: true, username: 'GitHub' },
      content: '',
      embeds: [
        {
          title: '[Alex-Keyes/airborne] Pull request closed: #600 Sort vault by airport distance',
          url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        },
      ],
    })
    expect(closed).toEqual([
      {
        kind: 'closed',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 600,
        url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        via: 'embed',
      },
    ])
  })

  test('ignores non-terminal PR webhook events even when PR title or body mentions merged/closed', () => {
    const nonTerminalTitles = [
      '[Alex-Keyes/airborne] Pull request opened: #601 Auto-archive thread when PR is merged',
      '[Alex-Keyes/airborne] Pull request reopened: #601 Handle closed PRs',
      '[Alex-Keyes/airborne] Pull request review submitted: #601 Auto-archive merged PRs',
      '[Alex-Keyes/airborne] New comment on pull request #601: Auto-archive merged PRs',
      '[Alex-Keyes/airborne] Pull request ready for review: #601 Merged PR watcher',
      '[Alex-Keyes/airborne] Pull request converted to draft: #601 Merged PR watcher',
    ]

    for (const title of nonTerminalTitles) {
      const events = parseGitHubWebhookPrEvents({
        webhookId: 'wh-1',
        embeds: [
          {
            title,
            url: 'https://github.com/Alex-Keyes/airborne/pull/601',
            description: 'This PR was merged into main in our test notes.',
          },
        ],
      })
      expect(events).toEqual([])
    }

    // Plain-text opened notification should also be ignored
    expect(
      parseGitHubWebhookPrEvents({
        webhookId: 'wh-1',
        content:
          'Opened PR #601: Auto-archive merged PRs https://github.com/Alex-Keyes/airborne/pull/601',
      }),
    ).toEqual([])
  })

  test('parses Discord /github push embeds for merge commits and squash-merge (#N) commits', () => {
    const pushEvents = parseGitHubWebhookPrEvents({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[airborne:main] 2 new commits',
          url: 'https://github.com/Alex-Keyes/airborne/compare/aaa111...bbb222',
          description: [
            '[`aaa1111`](https://github.com/Alex-Keyes/airborne/commit/aaa1111) Merge pull request #600 from Alex-Keyes/gemma/sort - Alex-Keyes',
            '[`bbb2222`](https://github.com/Alex-Keyes/airborne/commit/bbb2222) Fix vault header (#605) - Alex-Keyes',
            '[`ccc3333`](https://github.com/Alex-Keyes/airborne/commit/ccc3333) Regular chore commit - Alex-Keyes',
          ].join('\n'),
        },
      ],
    })

    expect(pushEvents).toEqual([
      {
        kind: 'merged',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 600,
        url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        via: 'push',
      },
      {
        kind: 'closed',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 605,
        url: 'https://github.com/Alex-Keyes/airborne/pull/605',
        via: 'push',
      },
    ])
  })

  test('parses custom GitHub Action embeds (author, fields, description) and plain-text content', () => {
    // Author + field style
    expect(
      parseGitHubWebhookPrEvents({
        webhookId: 'wh-custom',
        embeds: [
          {
            title: 'Sort vault by airport distance',
            url: 'https://github.com/Alex-Keyes/airborne/pull/600',
            author: { name: 'Alex-Keyes (Merged 🔀)' },
            fields: [{ name: 'Status', value: 'Merged' }],
          },
        ],
      }),
    ).toEqual([
      {
        kind: 'merged',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 600,
        url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        via: 'embed',
      },
    ])

    // Explicit Merged: false with State: closed must classify as closed (not merged)
    expect(
      parseGitHubWebhookPrEvents({
        webhookId: 'wh-custom',
        embeds: [
          {
            title: 'Abandoned experiment',
            url: 'https://github.com/Alex-Keyes/airborne/pull/602',
            fields: [
              { name: 'Merged', value: 'false' },
              { name: 'State', value: 'closed' },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        kind: 'closed',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 602,
        url: 'https://github.com/Alex-Keyes/airborne/pull/602',
        via: 'embed',
      },
    ])

    // Description style with PR URL in field
    expect(
      parseGitHubWebhookPrEvents({
        webhookId: 'wh-custom',
        embeds: [
          {
            title: '✅ Pull Request Merged: Airport distance sort',
            description: 'Merged by **Alex-Keyes** into `main`',
            fields: [
              {
                name: 'Link',
                value: '[PR #600](https://github.com/Alex-Keyes/airborne/pull/600)',
              },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        kind: 'merged',
        owner: 'Alex-Keyes',
        repo: 'airborne',
        number: 600,
        url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        via: 'embed',
      },
    ])

    // Plain-text content without URL (repo:branch bracket)
    expect(
      parseGitHubWebhookPrEvents({
        webhookId: 'wh-text',
        content: '[airborne:main] Pull request merged: #600 Sort vault',
      }),
    ).toEqual([
      {
        kind: 'merged',
        repo: 'airborne',
        number: 600,
        via: 'content',
      },
    ])
  })

  test('handleDiscordMessage archives tracked threads immediately on merged webhook without polling GitHub', async () => {
    const stateDir = makeTempDir()
    const archived: Array<{ threadId: string; notice: string }> = []
    let apiCalls = 0

    const watcher = new GitHubPrWatcher({
      stateDir,
      pollIntervalMs: 0, // webhook-only mode
      checkPrStatus: async () => {
        apiCalls++
        return { state: 'OPEN' }
      },
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    // start() in webhook-only mode should be safe and not fail
    watcher.start()
    watcher.observeText('thread-a', 'Working on https://github.com/Alex-Keyes/airborne/pull/600')
    watcher.observeText('thread-b', 'Reviewing https://github.com/Alex-Keyes/airborne/pull/600')
    watcher.observeText('thread-c', 'Other PR https://github.com/Alex-Keyes/airborne/pull/700')

    // Unrelated PR webhook -> no archive, no API call
    const unrelated = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[Alex-Keyes/airborne] Pull request merged: #999 Unrelated',
          url: 'https://github.com/Alex-Keyes/airborne/pull/999',
        },
      ],
    })
    expect(unrelated).toEqual({ matchedPrs: 0, archivedThreads: [], verifiedPrs: 0 })
    expect(apiCalls).toBe(0)

    // Matching merged webhook (even with repo-only bracket!) -> archives both thread-a and thread-b immediately
    const res = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      content: '[airborne:main] Pull request merged: #600 Sort vault',
    })
    expect(res).toEqual({
      matchedPrs: 1,
      archivedThreads: ['thread-a', 'thread-b'],
      verifiedPrs: 0,
    })
    expect(apiCalls).toBe(0)
    expect(archived).toEqual([
      { threadId: 'thread-a', notice: '✅ PR #600 merged — archiving thread.' },
      { threadId: 'thread-b', notice: '✅ PR #600 merged — archiving thread.' },
    ])
    // Only thread-c remains tracked and persisted
    expect(watcher.getEntries().map(e => e.threadId)).toEqual(['thread-c'])
    const persisted = JSON.parse(readFileSync(join(stateDir, 'pr-watches.json'), 'utf8'))
    expect(persisted.entries.map((e: { threadId: string }) => e.threadId)).toEqual(['thread-c'])
    watcher.stop()
  })

  test('handleDiscordMessage verifies ambiguous Pull request closed and push (#N) webhooks against GitHub', async () => {
    const archived: Array<{ threadId: string; notice: string }> = []
    const statuses = new Map<number, GitHubPrStatus>([
      [600, { state: 'MERGED', mergedAt: '2026-11-29T14:40:00Z' }],
      [601, { state: 'CLOSED', closedAt: '2026-11-29T14:40:00Z' }],
      [602, { state: 'OPEN' }],
    ])
    const checked: number[] = []

    const watcher = new GitHubPrWatcher({
      persist: false,
      archiveOnClose: false,
      checkPrStatus: async ref => {
        checked.push(ref.number)
        return statuses.get(ref.number) ?? { state: 'OPEN' }
      },
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    watcher.observeText('t-600', 'https://github.com/Alex-Keyes/airborne/pull/600')
    watcher.observeText('t-601', 'https://github.com/Alex-Keyes/airborne/pull/601')
    watcher.observeText('t-602', 'https://github.com/Alex-Keyes/airborne/pull/602')

    // 1. Native Discord /github "Pull request closed: #600" when PR was actually merged -> verifies & archives
    const res600 = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[Alex-Keyes/airborne] Pull request closed: #600 Sort vault',
          url: 'https://github.com/Alex-Keyes/airborne/pull/600',
        },
      ],
    })
    expect(res600).toEqual({ matchedPrs: 1, archivedThreads: ['t-600'], verifiedPrs: 1 })
    expect(archived).toEqual([
      { threadId: 't-600', notice: '✅ PR #600 merged — archiving thread.' },
    ])

    // 2. Native Discord /github "Pull request closed: #601" when PR was closed without merge -> untracks only
    const res601 = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[Alex-Keyes/airborne] Pull request closed: #601 Draft abandoned',
          url: 'https://github.com/Alex-Keyes/airborne/pull/601',
        },
      ],
    })
    expect(res601).toEqual({ matchedPrs: 1, archivedThreads: [], verifiedPrs: 1 })
    expect(watcher.getEntries('t-601')).toHaveLength(0)

    // 3. Push commit referencing (#602) on another branch while PR #602 is still OPEN -> keeps watching!
    const res602Open = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[airborne:feature-x] 1 new commit',
          url: 'https://github.com/Alex-Keyes/airborne/commit/deadbeef',
          description:
            '[`deadbeef`](https://github.com/Alex-Keyes/airborne/commit/deadbeef) WIP follow-up (#602) - Alex-Keyes',
        },
      ],
    })
    expect(res602Open).toEqual({ matchedPrs: 1, archivedThreads: [], verifiedPrs: 1 })
    expect(watcher.getEntries('t-602')).toHaveLength(1)

    // 4. Once #602 actually squash-merges -> push (#602) verifies MERGED and archives immediately
    statuses.set(602, { state: 'MERGED', mergedAt: '2026-11-29T14:45:00Z' })
    const res602Merged = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[airborne:main] 1 new commit',
          url: 'https://github.com/Alex-Keyes/airborne/commit/cafebabe',
          description:
            '[`cafebabe`](https://github.com/Alex-Keyes/airborne/commit/cafebabe) Ship feature (#602) - Alex-Keyes',
        },
      ],
    })
    expect(res602Merged).toEqual({ matchedPrs: 1, archivedThreads: ['t-602'], verifiedPrs: 1 })
    expect(archived).toEqual([
      { threadId: 't-600', notice: '✅ PR #600 merged — archiving thread.' },
      { threadId: 't-602', notice: '✅ PR #602 merged — archiving thread.' },
    ])
    expect(checked).toEqual([600, 601, 602, 602])
    expect(watcher.size).toBe(0)
  })

  test('prevents duplicate archive notices when webhook and poll race concurrently', async () => {
    const archived: Array<{ threadId: string; notice: string }> = []
    let releaseArchive!: () => void
    const archiveBarrier = new Promise<void>(resolve => {
      releaseArchive = resolve
    })

    const watcher = new GitHubPrWatcher({
      persist: false,
      checkPrStatus: async () => ({ state: 'MERGED', mergedAt: new Date().toISOString() }),
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        await archiveBarrier
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    watcher.observeText('t-race', 'https://github.com/Alex-Keyes/airborne/pull/610')

    const pollPromise = watcher.pollOnce()
    const webhookPromise = watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[Alex-Keyes/airborne] Pull request merged: #610 Race test',
          url: 'https://github.com/Alex-Keyes/airborne/pull/610',
        },
      ],
    })

    releaseArchive()
    await Promise.all([pollPromise, webhookPromise])

    expect(archived).toHaveLength(1)
    expect(watcher.size).toBe(0)
  })

  test('prevents re-archive loop when a reopened thread re-mentions the same PR URL within grace window', async () => {
    const archived: Array<{ threadId: string; notice: string }> = []
    let nowMs = 1_750_000_000_000
    const mergedAt = new Date(nowMs + 10_000).toISOString()

    let watcher!: GitHubPrWatcher
    watcher = new GitHubPrWatcher({
      persist: false,
      now: () => nowMs,
      checkPrStatus: async () => ({ state: 'MERGED', mergedAt }),
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        // Mirror DiscordToolbox.onThreadArchived -> prWatcher.untrackThread(threadId)
        watcher.untrackThread(threadId)
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    watcher.observeText('t-reopen', 'Opened https://github.com/org/repo/pull/55')
    nowMs += 15_000
    await watcher.pollOnce()
    expect(archived).toEqual([
      { threadId: 't-reopen', notice: '✅ PR #55 merged — archiving thread.' },
    ])
    expect(watcher.size).toBe(0)

    // Thread is reopened 30s later (well within the 10m preexistingMergeGraceMs)
    // and a follow-up message mentions the same PR URL -> must NOT re-track or re-archive
    nowMs += 30_000
    const reAdded = watcher.observeText(
      't-reopen',
      'Following up on https://github.com/org/repo/pull/55 after reopening',
    )
    expect(reAdded).toHaveLength(0)
    expect(watcher.size).toBe(0)

    await watcher.pollOnce()
    expect(archived).toHaveLength(1)

    // Explicit watch_pr / !agy watch still overrides ignoredKeys
    const explicit = watcher.trackFromUrl('t-reopen', 'https://github.com/org/repo/pull/55')
    expect(explicit.tracked).toBe(true)
    await watcher.pollOnce()
    expect(archived).toHaveLength(2)
  })

  test('keeps multi-PR threads open until the last tracked PR finishes (poll, webhook, and close)', async () => {
    const archived: Array<{ threadId: string; notice: string }> = []
    const nowMs = 1_750_000_000_000
    const statuses = new Map<number, GitHubPrStatus>([
      [101, { state: 'MERGED', mergedAt: new Date(nowMs).toISOString() }],
      [102, { state: 'OPEN' }],
      [201, { state: 'OPEN' }],
      [202, { state: 'OPEN' }],
    ])

    const watcher = new GitHubPrWatcher({
      persist: false,
      now: () => nowMs,
      checkPrStatus: async ref => statuses.get(ref.number) ?? { state: 'OPEN' },
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    // 1. Poll path: rollup thread with PR #101 and PR #102
    watcher.observeText(
      't-rollup',
      'Tracking https://github.com/org/repo/pull/101 and https://github.com/org/repo/pull/102',
    )
    expect(watcher.getEntries('t-rollup')).toHaveLength(2)

    await watcher.pollOnce()
    // PR #101 merged -> untracked & ignored, but thread stays open while #102 is open
    expect(archived).toEqual([])
    expect(watcher.getEntries('t-rollup').map(e => e.number)).toEqual([102])
    // Re-mentioning #101 does not re-track it
    expect(watcher.observeText('t-rollup', 'https://github.com/org/repo/pull/101')).toHaveLength(0)

    // Now PR #102 (last remaining PR) merges -> thread archives
    statuses.set(102, { state: 'MERGED', mergedAt: new Date(nowMs + 5_000).toISOString() })
    await watcher.pollOnce()
    expect(archived).toEqual([
      { threadId: 't-rollup', notice: '✅ PR #102 merged — archiving thread.' },
    ])
    expect(watcher.getEntries('t-rollup')).toHaveLength(0)

    // 2. Webhook path: thread tracking #201 and #202
    watcher.observeText(
      't-wh-rollup',
      'https://github.com/org/repo/pull/201 https://github.com/org/repo/pull/202',
    )
    const wh1 = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[org/repo] Pull request merged: #201 First PR',
          url: 'https://github.com/org/repo/pull/201',
        },
      ],
    })
    expect(wh1).toEqual({ matchedPrs: 1, archivedThreads: [], verifiedPrs: 0 })
    expect(watcher.getEntries('t-wh-rollup').map(e => e.number)).toEqual([202])

    const wh2 = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[org/repo] Pull request merged: #202 Second PR',
          url: 'https://github.com/org/repo/pull/202',
        },
      ],
    })
    expect(wh2).toEqual({ matchedPrs: 1, archivedThreads: ['t-wh-rollup'], verifiedPrs: 0 })
    expect(archived).toEqual([
      { threadId: 't-rollup', notice: '✅ PR #102 merged — archiving thread.' },
      { threadId: 't-wh-rollup', notice: '✅ PR #202 merged — archiving thread.' },
    ])

    // 3. archiveOnClose path: last PR closing archives thread
    const archivedClose: Array<{ threadId: string; notice: string }> = []
    const closeStatuses = new Map<number, GitHubPrStatus>([
      [301, { state: 'MERGED', mergedAt: new Date(nowMs).toISOString() }],
      [302, { state: 'OPEN' }],
    ])
    const closeWatcher = new GitHubPrWatcher({
      persist: false,
      archiveOnClose: true,
      now: () => nowMs,
      checkPrStatus: async ref => closeStatuses.get(ref.number) ?? { state: 'OPEN' },
      archiveThread: async (threadId, notice) => {
        archivedClose.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })
    closeWatcher.observeText(
      't-close-multi',
      'https://github.com/org/repo/pull/301 https://github.com/org/repo/pull/302',
    )
    await closeWatcher.pollOnce()
    expect(archivedClose).toEqual([])
    expect(closeWatcher.getEntries('t-close-multi').map(e => e.number)).toEqual([302])

    closeStatuses.set(302, { state: 'CLOSED', closedAt: new Date(nowMs + 5_000).toISOString() })
    await closeWatcher.pollOnce()
    expect(archivedClose).toEqual([
      { threadId: 't-close-multi', notice: '🚫 PR #302 closed — archiving thread.' },
    ])
  })

  test('defers archiving while hasActiveWork reports running/queued work on the thread', async () => {
    const archived: Array<{ threadId: string; notice: string }> = []
    const busyThreads = new Set<string>(['t-busy'])
    const nowMs = 1_750_000_000_000

    const watcher = new GitHubPrWatcher({
      persist: false,
      now: () => nowMs,
      hasActiveWork: threadId => busyThreads.has(threadId),
      checkPrStatus: async () => ({ state: 'MERGED', mergedAt: new Date(nowMs).toISOString() }),
      archiveThread: async (threadId, notice) => {
        archived.push({ threadId, notice })
        return { alreadyArchived: false }
      },
      log: () => {},
      logError: () => {},
    })

    watcher.observeText('t-busy', 'Working on https://github.com/org/repo/pull/400')

    // Merge webhook arrives mid-run -> deferred, entry stays tracked
    const whRes = await watcher.handleDiscordMessage({
      webhookId: 'wh-1',
      embeds: [
        {
          title: '[org/repo] Pull request merged: #400 Busy PR',
          url: 'https://github.com/org/repo/pull/400',
        },
      ],
    })
    expect(whRes).toEqual({ matchedPrs: 1, archivedThreads: [], verifiedPrs: 0 })
    expect(archived).toEqual([])
    expect(watcher.getEntries('t-busy')).toHaveLength(1)

    // Fallback poll while still busy -> still deferred
    await watcher.pollOnce()
    expect(archived).toEqual([])
    expect(watcher.getEntries('t-busy')).toHaveLength(1)

    // Worker finishes -> next poll archives cleanly
    busyThreads.delete('t-busy')
    await watcher.pollOnce()
    expect(archived).toEqual([
      { threadId: 't-busy', notice: '✅ PR #400 merged — archiving thread.' },
    ])
    expect(watcher.size).toBe(0)
  })
})

describe('Thread PR URL observation helpers', () => {
  test('shouldObserveExternalBotThreadMessage allows non-webhook bots in opted-in threads and skips webhooks/merges', () => {
    const groups = { 'parent-1': { requireMention: true, allowFrom: [] } }
    const optedThread = { isThread: () => true, parentId: 'parent-1' }
    const unoptedThread = { isThread: () => true, parentId: 'parent-other' }
    const guildCh = { isThread: () => false, parentId: null }

    // External bot (e.g. Claude) posting a PR link in an opted-in thread -> observe
    expect(
      shouldObserveExternalBotThreadMessage(
        {
          webhookId: null,
          channelId: 't-1',
          author: { id: 'claude-bot', bot: true },
          content: 'Opened PR https://github.com/org/repo/pull/77',
          channel: optedThread,
        },
        groups,
      ),
    ).toBe(true)

    // Webhook message -> skip (handled by handleDiscordMessage only)
    expect(
      shouldObserveExternalBotThreadMessage(
        {
          webhookId: 'wh-1',
          channelId: 't-1',
          content: 'https://github.com/org/repo/pull/77',
          channel: optedThread,
        },
        groups,
      ),
    ).toBe(false)

    // Non-webhook bot announcing a PR merge -> skip observeText (avoid re-tracking on merge event)
    expect(
      shouldObserveExternalBotThreadMessage(
        {
          webhookId: null,
          channelId: 't-1',
          author: { id: 'gh-bot', bot: true },
          content: '[org/repo] Pull request merged: #77 https://github.com/org/repo/pull/77',
          channel: optedThread,
        },
        groups,
      ),
    ).toBe(false)

    // Un-opted-in parent channel or non-thread -> skip
    expect(
      shouldObserveExternalBotThreadMessage(
        {
          webhookId: null,
          channelId: 't-2',
          content: 'https://github.com/org/repo/pull/77',
          channel: unoptedThread,
        },
        groups,
      ),
    ).toBe(false)
    expect(
      shouldObserveExternalBotThreadMessage(
        {
          webhookId: null,
          channelId: 'parent-1',
          content: 'https://github.com/org/repo/pull/77',
          channel: guildCh,
        },
        groups,
      ),
    ).toBe(false)
  })

  test('shouldObserveUnmentionedThreadMessage observes opted-in threads for allowed users while skipping commands and unauthorized users', () => {
    const groups = {
      'parent-open': { requireMention: true, allowFrom: [] },
      'parent-restricted': { requireMention: true, allowFrom: ['u-allowed'] },
    }
    const openThread = { isThread: () => true, parentId: 'parent-open' }
    const restrictedThread = { isThread: () => true, parentId: 'parent-restricted' }
    const unoptedThread = { isThread: () => true, parentId: 'parent-nope' }
    const guildCh = { isThread: () => false, parentId: null }

    expect(
      shouldObserveUnmentionedThreadMessage(
        {
          channelId: 't-1',
          author: { id: 'u-anyone' },
          content: 'Here is the PR: https://github.com/org/repo/pull/88',
          channel: openThread,
        },
        groups,
      ),
    ).toBe(true)

    expect(
      shouldObserveUnmentionedThreadMessage(
        {
          channelId: 't-2',
          author: { id: 'u-allowed' },
          content: 'https://github.com/org/repo/pull/88',
          channel: restrictedThread,
        },
        groups,
      ),
    ).toBe(true)

    // Sender not in allowFrom -> skip
    expect(
      shouldObserveUnmentionedThreadMessage(
        {
          channelId: 't-2',
          author: { id: 'u-stranger' },
          content: 'https://github.com/org/repo/pull/88',
          channel: restrictedThread,
        },
        groups,
      ),
    ).toBe(false)

    // !agy command -> skip (so unwatch commands don't re-track)
    expect(
      shouldObserveUnmentionedThreadMessage(
        {
          channelId: 't-1',
          author: { id: 'u-anyone' },
          content: '!agy watch unwatch https://github.com/org/repo/pull/88',
          channel: openThread,
        },
        groups,
      ),
    ).toBe(false)

    // Un-opted-in channel or non-thread -> skip
    expect(
      shouldObserveUnmentionedThreadMessage(
        {
          channelId: 't-3',
          author: { id: 'u-anyone' },
          content: 'https://github.com/org/repo/pull/88',
          channel: unoptedThread,
        },
        groups,
      ),
    ).toBe(false)
    expect(
      shouldObserveUnmentionedThreadMessage(
        {
          channelId: 'parent-open',
          author: { id: 'u-anyone' },
          content: 'https://github.com/org/repo/pull/88',
          channel: guildCh,
        },
        groups,
      ),
    ).toBe(false)
  })
})
