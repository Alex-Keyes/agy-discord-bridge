import { describe, expect, test } from 'bun:test'

import { waitForDiscordConnectivity } from '../src/discord-login.ts'

describe('waitForDiscordConnectivity', () => {
  test('succeeds immediately on first attempt without logging retries', async () => {
    const logs: string[] = []
    let calls = 0

    const ok = await waitForDiscordConnectivity({
      probe: async () => {
        calls += 1
      },
      log: msg => logs.push(msg),
    })

    expect(ok).toBe(true)
    expect(calls).toBe(1)
    expect(logs).toEqual([])
  })

  test('retries with capped exponential backoff until Discord becomes reachable', async () => {
    const logs: string[] = []
    const delays: number[] = []
    let calls = 0

    const ok = await waitForDiscordConnectivity({
      initialDelayMs: 1000,
      maxDelayMs: 5000,
      probe: async () => {
        calls += 1
        if (calls <= 4) {
          throw new TypeError('getaddrinfo EAI_AGAIN discord.com')
        }
      },
      sleep: async ms => {
        delays.push(ms)
      },
      log: msg => logs.push(msg),
    })

    expect(ok).toBe(true)
    expect(calls).toBe(5)
    expect(delays).toEqual([1000, 2000, 4000, 5000])
    expect(logs.length).toBe(5)
    expect(logs[0]).toContain('EAI_AGAIN discord.com')
    expect(logs[4]).toContain('established on attempt 5')
  })

  test('aborts cleanly during backoff when shutdown signal fires', async () => {
    const controller = new AbortController()
    const logs: string[] = []
    let calls = 0

    const promise = waitForDiscordConnectivity({
      initialDelayMs: 10_000,
      signal: controller.signal,
      probe: async () => {
        calls += 1
        throw new Error('network down')
      },
      log: msg => logs.push(msg),
    })

    // Let the first probe fail and enter sleep, then abort.
    await new Promise(resolve => setTimeout(resolve, 25))
    controller.abort()

    const ok = await promise
    expect(ok).toBe(false)
    expect(calls).toBe(1)
    expect(logs.length).toBe(1)
  })
})
