import { afterEach, describe, expect, test } from 'bun:test'
import { ChannelType, type Client } from 'discord.js'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { chunkMarkdown } from '../src/chunk.ts'
import { AccessStore, defaultAccess, saveAccessFile } from '../src/config.ts'
import { DiscordToolbox } from '../src/discord-tools.ts'
import { formatMarkdownTables } from '../src/markdown-table.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-table-format-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('formatMarkdownTables', () => {
  test('converts a standard GFM pipe table into a ```text ASCII table', () => {
    const input = [
      'Summary:',
      '',
      '| Name | Role | Status |',
      '| --- | --- | --- |',
      '| Alice | Coordinator | Active |',
      '| Bob | Worker | Idle |',
      '',
      'All good.',
    ].join('\n')

    const expected = [
      'Summary:',
      '',
      '```text',
      '+-------+-------------+--------+',
      '| Name  | Role        | Status |',
      '+-------+-------------+--------+',
      '| Alice | Coordinator | Active |',
      '| Bob   | Worker      | Idle   |',
      '+-------+-------------+--------+',
      '```',
      '',
      'All good.',
    ].join('\n')

    expect(formatMarkdownTables(input)).toBe(expected)
  })

  test('supports compact tables without leading or trailing pipes', () => {
    const input = ['Key | Value', '---|---', 'foo | 1', 'bar | 20'].join('\n')
    const expected = [
      '```text',
      '+-----+-------+',
      '| Key | Value |',
      '+-----+-------+',
      '| foo | 1     |',
      '| bar | 20    |',
      '+-----+-------+',
      '```',
    ].join('\n')

    expect(formatMarkdownTables(input)).toBe(expected)
  })

  test('respects left, center, and right column alignments', () => {
    const input = [
      '| Left | Center | Right | Default |',
      '| :--- | :----: | ----: | ------- |',
      '| a | b | 1 | x |',
      '| longer | mid | 1000 | y |',
    ].join('\n')

    const expected = [
      '```text',
      '+--------+--------+-------+---------+',
      '| Left   | Center | Right | Default |',
      '+--------+--------+-------+---------+',
      '| a      |   b    |     1 | x       |',
      '| longer |  mid   |  1000 | y       |',
      '+--------+--------+-------+---------+',
      '```',
    ].join('\n')

    expect(formatMarkdownTables(input)).toBe(expected)
  })

  test('leaves tables inside existing fenced code blocks untouched', () => {
    const input = [
      'Example markdown table:',
      '```markdown',
      '| Col1 | Col2 |',
      '|------|------|',
      '| raw  | kept |',
      '```',
      '',
      '~~~md',
      '| Tilde | Fence |',
      '| ----- | ----- |',
      '| still | raw   |',
      '~~~',
      '',
      '````text',
      '```',
      '| Nested | Backticks |',
      '| ------ | --------- |',
      '| stay   | untouched |',
      '```',
      '````',
    ].join('\n')

    expect(formatMarkdownTables(input)).toBe(input)
  })

  test('converts multiple tables in one message while leaving code blocks untouched', () => {
    const input = [
      '### First',
      '| A | B |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '```md',
      '| Keep | Me |',
      '|------|----|',
      '| raw  | ok |',
      '```',
      '',
      '### Second',
      '| Metric | Value |',
      '| :--- | ---: |',
      '| Latency | 42ms |',
      '| Errors | 0 |',
    ].join('\n')

    const expected = [
      '### First',
      '```text',
      '+---+---+',
      '| A | B |',
      '+---+---+',
      '| 1 | 2 |',
      '+---+---+',
      '```',
      '',
      '```md',
      '| Keep | Me |',
      '|------|----|',
      '| raw  | ok |',
      '```',
      '',
      '### Second',
      '```text',
      '+---------+-------+',
      '| Metric  | Value |',
      '+---------+-------+',
      '| Latency |  42ms |',
      '| Errors  |     0 |',
      '+---------+-------+',
      '```',
    ].join('\n')

    expect(formatMarkdownTables(input)).toBe(expected)
  })

  test('cleans inline markdown in cells while preserving code spans, snake_case, and escaped pipes', () => {
    const input = [
      '| **Field** | *Details* |',
      '| --- | --- |',
      '| `max_chunk_limit` | Uses **2000** chars & `a * b * c` |',
      '| snake_case_var | See [chunk.ts](file:///repo/src/chunk.ts) ~~old~~ |',
      '| Pipe test | Left \\| Right (2 * 3 * 4) |',
      '| Multi-line | First line<br>Second line |',
    ].join('\n')

    const expected = [
      '```text',
      '+-----------------+-----------------------------+',
      '| Field           | Details                     |',
      '+-----------------+-----------------------------+',
      '| max_chunk_limit | Uses 2000 chars & a * b * c |',
      '| snake_case_var  | See chunk.ts old            |',
      '| Pipe test       | Left | Right (2 * 3 * 4)    |',
      '| Multi-line      | First line                  |',
      '|                 | Second line                 |',
      '+-----------------+-----------------------------+',
      '```',
    ].join('\n')

    expect(formatMarkdownTables(input)).toBe(expected)
  })

  test('handles header-only tables, single-column tables, empty cells, and ragged rows', () => {
    const headerOnly = ['| Only | Header |', '| --- | --- |'].join('\n')
    expect(formatMarkdownTables(headerOnly)).toBe(
      [
        '```text',
        '+------+--------+',
        '| Only | Header |',
        '+------+--------+',
        '```',
      ].join('\n'),
    )

    const singleCol = ['| Item |', '| --- |', '| alpha |', '| |'].join('\n')
    expect(formatMarkdownTables(singleCol)).toBe(
      [
        '```text',
        '+-------+',
        '| Item  |',
        '+-------+',
        '| alpha |',
        '|       |',
        '+-------+',
        '```',
      ].join('\n'),
    )

    const ragged = [
      '| A | B |',
      '| --- | --- |',
      '| 1 |',
      '| 2 | 3 | 4 |',
    ].join('\n')
    expect(formatMarkdownTables(ragged)).toBe(
      [
        '```text',
        '+---+---+---+',
        '| A | B |   |',
        '+---+---+---+',
        '| 1 |   |   |',
        '| 2 | 3 | 4 |',
        '+---+---+---+',
        '```',
      ].join('\n'),
    )
  })

  test('aligns wide Unicode characters and emojis using display width', () => {
    const input = [
      '| Check | Result |',
      '| --- | --- |',
      '| Build | ✅ Pass |',
      '| Lint | OK |',
    ].join('\n')

    const out = formatMarkdownTables(input)
    const lines = out.split('\n')
    // Top border and every row should have identical visual display width
    const expectedWidth = Bun.stringWidth(lines[1]!)
    for (const line of lines.slice(1, -1)) {
      expect(Bun.stringWidth(line)).toBe(expectedWidth)
    }
  })

  test('does not touch non-table pipe lines, setext headings, mismatched delimiters, or indented blocks', () => {
    const cases = [
      'just a | pipe | line',
      'Title | Subtitle\n----------------',
      '| A | B |\n| --- | --- | --- |\n| 1 | 2 |',
      '| A | B |\n| foo | bar |',
      '    | Indented | Code |\n    | --- | --- |\n    | 1 | 2 |',
      '> | Quoted | Table |\n> | --- | --- |\n> | 1 | 2 |',
      'plain text\r\nwith crlf\r\nand no tables',
    ]

    for (const sample of cases) {
      expect(formatMarkdownTables(sample)).toBe(sample)
    }
  })

  test('neutralizes embedded triple backticks inside cell content so outer fence stays valid', () => {
    const input = ['| Token |', '| --- |', '| `` ``` `` |'].join('\n')
    const out = formatMarkdownTables(input)
    const chunks = chunkMarkdown(out, 2000)
    expect(chunks).toHaveLength(1)
    const fenceLines = out.match(/^```/gm) ?? []
    expect(fenceLines).toHaveLength(2)
  })
})

describe('DiscordToolbox outbound Markdown table formatting', () => {
  function setupMockToolbox() {
    const stateDir = makeTempDir()
    const access = defaultAccess()
    access.groups['parent-1'] = { requireMention: false, allowFrom: ['u1'] }
    saveAccessFile(access, stateDir)
    const accessStore = new AccessStore(stateDir, false)

    const sentMessages: string[] = []
    const editedMessages: string[] = []
    const observedThreadTexts: string[] = []

    const mockThread = {
      id: 'thread-1',
      parentId: 'parent-1',
      type: ChannelType.PublicThread,
      archived: false,
      locked: false,
      isTextBased: () => true,
      isThread: () => true,
      async send(payload: { content: string }) {
        sentMessages.push(payload.content)
        return { id: `msg-${sentMessages.length}` }
      },
      async edit() {
        return mockThread
      },
      messages: {
        async fetch(msgId: string) {
          return {
            id: msgId,
            async edit(text: string) {
              editedMessages.push(text)
              return { id: msgId }
            },
          }
        },
      },
    }

    const mockClient = {
      channels: {
        async fetch(id: string) {
          return id === 'thread-1' ? mockThread : null
        },
      },
    } as unknown as Client

    const toolbox = new DiscordToolbox(mockClient, accessStore, undefined, {
      onThreadMessage: (_threadId, _parentId, text) => {
        observedThreadTexts.push(text)
      },
    })

    return { toolbox, sentMessages, editedMessages, observedThreadTexts }
  }

  test('formats Markdown tables in reply, edit_message, and archive_thread while preserving PR URL observation', async () => {
    const { toolbox, sentMessages, editedMessages, observedThreadTexts } = setupMockToolbox()

    const tableWithPrLink = [
      'Results:',
      '| PR | Status |',
      '| --- | :---: |',
      '| [PR #42](https://github.com/org/repo/pull/42) | **Merged** |',
    ].join('\n')

    const replyRes = await toolbox.callTool('reply', {
      chat_id: 'thread-1',
      text: tableWithPrLink,
    })
    expect(replyRes.isError).toBeUndefined()
    expect(sentMessages[0]).toContain('```text\n+--------+--------+\n')
    expect(sentMessages[0]).toContain('| PR #42 | Merged |')
    // Original raw text (including PR URL inside markdown link) is preserved for PR watcher
    expect(observedThreadTexts[0]).toContain('https://github.com/org/repo/pull/42')

    const editRes = await toolbox.callTool('edit_message', {
      chat_id: 'thread-1',
      message_id: 'msg-1',
      text: '| Step | State |\n| --- | ---: |\n| Tests | Pass |',
    })
    expect(editRes.isError).toBeUndefined()
    expect(editedMessages[0]).toBe(
      [
        '```text',
        '+-------+-------+',
        '| Step  | State |',
        '+-------+-------+',
        '| Tests |  Pass |',
        '+-------+-------+',
        '```',
      ].join('\n'),
    )

    const archiveRes = await toolbox.callTool('archive_thread', {
      thread_id: 'thread-1',
      message: '| Summary | Value |\n| --- | --- |\n| Done | Yes |',
    })
    expect(archiveRes.isError).toBeUndefined()
    expect(sentMessages[1]).toContain('```text\n+---------+-------+\n')
    expect(sentMessages[1]).toContain('| Done    | Yes   |')
  })
})
