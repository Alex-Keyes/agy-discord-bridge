import { describe, expect, test } from 'bun:test'
import {
  StreamingReplyController,
  couldStillBeNoReply,
  type StreamedMessageHandle,
} from '../src/reply-streamer.ts'

interface MockSentMessage {
  id: string
  chunkIndex: number
  history: string[]
  deleted: boolean
}

function createMockDiscordSink(options?: {
  failEditOnId?: string
  sendDelayMs?: number
  editDelayMs?: number
}) {
  const messages: MockSentMessage[] = []
  let nextId = 1

  const sendChunk = async (
    content: string,
    chunkIndex: number,
  ): Promise<StreamedMessageHandle> => {
    if (options?.sendDelayMs) await Bun.sleep(options.sendDelayMs)
    const id = `msg-${nextId++}`
    const record: MockSentMessage = {
      id,
      chunkIndex,
      history: [content],
      deleted: false,
    }
    messages.push(record)

    return {
      id,
      edit: async nextContent => {
        if (options?.editDelayMs) await Bun.sleep(options.editDelayMs)
        if (options?.failEditOnId === id) {
          throw new Error('Unknown Message (deleted)')
        }
        record.history.push(nextContent)
      },
      delete: async () => {
        record.deleted = true
      },
    }
  }

  return { messages, sendChunk }
}

describe('couldStillBeNoReply', () => {
  test('buffers empty text and partial/complete NO_REPLY prefixes', () => {
    expect(couldStillBeNoReply('')).toBe(true)
    expect(couldStillBeNoReply('   \n  ')).toBe(true)
    expect(couldStillBeNoReply('N')).toBe(true)
    expect(couldStillBeNoReply('NO')).toBe(true)
    expect(couldStillBeNoReply('no_rep')).toBe(true)
    expect(couldStillBeNoReply('NO_REPLY')).toBe(true)
    expect(couldStillBeNoReply('[NO_REPLY]')).toBe(true)
    expect(couldStillBeNoReply('`NO_REPLY`')).toBe(true)
    expect(couldStillBeNoReply('`NO_')).toBe(true)
    expect(couldStillBeNoReply('NO_REPLY\nNO_REPLY')).toBe(true)
    expect(couldStillBeNoReply('NO_REPLY\nNO_')).toBe(true)
    expect(couldStillBeNoReply('[')).toBe(true)
  })

  test('immediately allows non-NO_REPLY text, code fences, and multi-line real answers', () => {
    expect(couldStillBeNoReply('Hello')).toBe(false)
    expect(couldStillBeNoReply('No.')).toBe(false)
    expect(couldStillBeNoReply('Not sure')).toBe(false)
    expect(couldStillBeNoReply('Now let us check')).toBe(false)
    expect(couldStillBeNoReply('NO_REPLY is a sentinel')).toBe(false)
    expect(couldStillBeNoReply('[Info] Ready')).toBe(false)
    expect(couldStillBeNoReply('```')).toBe(false)
    expect(couldStillBeNoReply('```ts\nconst x = 1')).toBe(false)
    expect(couldStillBeNoReply('NO_REPLY\nActual helpful answer')).toBe(false)
  })
})

describe('StreamingReplyController', () => {
  test('streams progressively with throttled edits and finalizes with ASCII table formatting', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      editIntervalMs: 60,
      initialDelayMs: 10,
      sendChunk: sink.sendChunk,
    })

    streamer.onTextDelta('Summary:\n\n')
    await Bun.sleep(25)
    expect(sink.messages).toHaveLength(1)
    expect(sink.messages[0]!.history).toEqual(['Summary:'])

    // Rapid deltas within the 60ms throttle window should coalesce into one edit
    streamer.onTextDelta('| Model | Latency |\n')
    streamer.onTextDelta('| --- | --- |\n')
    streamer.onTextDelta('| Hydrogen | 1.3s |')
    await Bun.sleep(80)
    expect(sink.messages[0]!.history.length).toBe(2)

    const finalRaw = 'Summary:\n\n| Model | Latency |\n| --- | --- |\n| Hydrogen | 1.3s |'
    const outcome = await streamer.finalize(finalRaw)
    expect(outcome.usedStreaming).toBe(true)
    expect(outcome.messageCount).toBe(1)

    const finalContent = sink.messages[0]!.history.at(-1)!
    // Final edit converts Markdown table into monospace ASCII table
    expect(finalContent).toContain('```')
    expect(finalContent).toContain('Hydrogen')
    expect(finalContent).toContain('1.3s')
    expect(finalContent).not.toContain('| --- |')
  })

  test('never sends a Discord message when NO_REPLY streams token by token', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      editIntervalMs: 30,
      initialDelayMs: 5,
      sendChunk: sink.sendChunk,
    })

    for (const ch of ['N', 'O', '_', 'R', 'E', 'P', 'L', 'Y']) {
      streamer.onTextDelta(ch)
      await Bun.sleep(8)
    }

    expect(sink.messages).toHaveLength(0)
    streamer.abort()
    expect(sink.messages).toHaveLength(0)
  })

  test('delivers a short valid response like "No" cleanly on finalize even though it is a NO_REPLY prefix', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      editIntervalMs: 30,
      initialDelayMs: 5,
      sendChunk: sink.sendChunk,
    })

    streamer.onTextDelta('No')
    await Bun.sleep(25)
    // Held during streaming because "No" could still become "NO_REPLY"
    expect(sink.messages).toHaveLength(0)

    const outcome = await streamer.finalize('No')
    expect(outcome.usedStreaming).toBe(false)
    expect(outcome.messageCount).toBe(1)
    expect(sink.messages[0]!.history).toEqual(['No'])
  })

  test('strips leaked leading NO_REPLY lines when real text follows in the same turn', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      editIntervalMs: 40,
      initialDelayMs: 5,
      sendChunk: sink.sendChunk,
    })

    streamer.onTextDelta('NO_REPLY', 1)
    await Bun.sleep(20)
    expect(sink.messages).toHaveLength(0)

    streamer.onTextDelta('Real answer after tool call', 2)
    await Bun.sleep(25)
    expect(sink.messages).toHaveLength(1)
    expect(sink.messages[0]!.history[0]).toBe('Real answer after tool call')

    // Final text already matches — skips redundant edit!
    const outcome = await streamer.finalize('Real answer after tool call')
    expect(outcome.usedStreaming).toBe(true)
    expect(sink.messages[0]!.history).toEqual(['Real answer after tool call'])
  })

  test('does not send or edit after abort() (e.g. explicit discord.reply MCP tool call)', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      editIntervalMs: 40,
      initialDelayMs: 50,
      sendChunk: sink.sendChunk,
    })

    streamer.onTextDelta('Posting via MCP tool instead...')
    // Explicit discord.reply tool called before initial delay elapses
    streamer.abort()
    await Bun.sleep(80)

    expect(sink.messages).toHaveLength(0)
    const outcome = await streamer.finalize('Posting via MCP tool instead...')
    expect(outcome.messageCount).toBe(0)
    expect(sink.messages).toHaveLength(0)
  })

  test('handles responses exceeding chunkLimit by finalizing chunk 0 and streaming overflow chunks', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      chunkLimit: 80,
      chunkMode: 'newline',
      editIntervalMs: 30,
      initialDelayMs: 5,
      sendChunk: sink.sendChunk,
    })

    const para1 = 'First paragraph with enough content to fill most of chunk zero.'
    const para2 = 'Second paragraph that overflows into a brand new message chunk.'
    const para3 = 'Third paragraph appended at the end.'

    streamer.onTextDelta(para1)
    await Bun.sleep(25)
    expect(sink.messages).toHaveLength(1)
    expect(sink.messages[0]!.chunkIndex).toBe(0)

    streamer.onTextDelta('\n\n' + para2)
    await Bun.sleep(50)
    expect(sink.messages).toHaveLength(2)
    expect(sink.messages[1]!.chunkIndex).toBe(1)

    const full = `${para1}\n\n${para2}\n\n${para3}`
    const outcome = await streamer.finalize(full)
    expect(outcome.usedStreaming).toBe(true)
    expect(outcome.messageCount).toBe(sink.messages.length)
    for (const msg of sink.messages) {
      expect(msg.history.at(-1)!.length).toBeLessThanOrEqual(80)
    }
    const recombined = sink.messages.map(m => m.history.at(-1)!).join('\n\n')
    expect(recombined).toContain('First paragraph')
    expect(recombined).toContain('Second paragraph')
    expect(recombined).toContain('Third paragraph')
  })

  test('recovers cleanly on finalize if the streamed message was deleted', async () => {
    const sink = createMockDiscordSink({ failEditOnId: 'msg-1' })
    const errors: unknown[] = []
    const streamer = new StreamingReplyController({
      editIntervalMs: 30,
      initialDelayMs: 5,
      sendChunk: sink.sendChunk,
      onError: err => errors.push(err),
    })

    streamer.onTextDelta('Draft text...')
    await Bun.sleep(25)
    expect(sink.messages).toHaveLength(1)

    const outcome = await streamer.finalize('Complete final answer!')
    expect(outcome.usedStreaming).toBe(true)
    expect(errors.length).toBeGreaterThan(0)
    // Replacement message sent with complete final text
    expect(sink.messages).toHaveLength(2)
    expect(sink.messages[1]!.history).toEqual(['Complete final answer!'])
  })

  test('cleans up extra streamed overflow messages if final authoritative response is shorter', async () => {
    const sink = createMockDiscordSink()
    const streamer = new StreamingReplyController({
      chunkLimit: 60,
      chunkMode: 'newline',
      editIntervalMs: 25,
      initialDelayMs: 5,
      sendChunk: sink.sendChunk,
    })

    streamer.onTextDelta(
      'Long intermediate step output that exceeds sixty characters easily.\n\nSecond overflow chunk here.',
      1,
    )
    await Bun.sleep(30)
    expect(sink.messages).toHaveLength(2)

    const outcome = await streamer.finalize('Concise final summary.')
    expect(outcome.messageCount).toBe(1)
    expect(sink.messages[0]!.history.at(-1)).toBe('Concise final summary.')
    expect(sink.messages[1]!.deleted).toBe(true)
  })
})
