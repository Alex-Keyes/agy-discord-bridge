import { describe, expect, test } from 'bun:test'
import { chunkMarkdown, chunkText } from '../src/chunk.ts'

describe('chunkText', () => {
  test('returns single chunk when under limit', () => {
    expect(chunkText('hello world', 2000, 'newline')).toEqual(['hello world'])
    expect(chunkText('hello world', 2000, 'length')).toEqual(['hello world'])
  })

  test('length mode hard-splits at limit', () => {
    const chunks = chunkText('abcdefghij', 4, 'length')
    expect(chunks).toEqual(['abcd', 'efgh', 'ij'])
  })

  test('newline mode preserves fenced code blocks across chunks', () => {
    const code = '```ts\n' + 'const x = 1;\n'.repeat(40) + '```'
    const chunks = chunkMarkdown(code, 300)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(300)
      const fenceLines = chunk.match(/^```/gm) ?? []
      expect(fenceLines.length % 2).toBe(0)
    }
    expect(chunks[0]).toStartWith('```ts\n')
    expect(chunks[1]).toStartWith('```ts\n')
  })

  test('caps limit at Discord 2000-character ceiling', () => {
    const long = 'a'.repeat(4500)
    const chunks = chunkText(long, 5000, 'length')
    expect(chunks.map(c => c.length)).toEqual([2000, 2000, 500])
  })

  test('avoids splitting mid-code-block when a ```text table fits cleanly in the next chunk', () => {
    const intro = 'Intro line.\n'.repeat(12).trimEnd() // ~143 chars
    const table = [
      '```text',
      '+----------+----------+',
      '| Column A | Column B |',
      '+----------+----------+',
      ...Array.from({ length: 8 }, (_, i) => `| Row ${i + 1}    | Val ${i + 1}    |`),
      '+----------+----------+',
      '```',
    ].join('\n') // ~300 chars

    const combined = `${intro}\n${table}`
    // Limit fits the table intact (360 > table.length) but not intro + table
    const chunks = chunkMarkdown(combined, 360)
    expect(chunks).toEqual([intro, table])
  })

  test('splits oversized ```text ASCII tables between rows with balanced fences and no empty blocks', () => {
    const header = [
      '```text',
      '+------+---------------------------+',
      '| ID   | Description               |',
      '+------+---------------------------+',
    ]
    const rows = Array.from(
      { length: 25 },
      (_, i) => `| #${String(i + 1).padEnd(3)} | Item description line ${String(i + 1).padStart(2, '0')}  |`,
    )
    const table = [...header, ...rows, '+------+---------------------------+', '```', 'Trailing note.'].join(
      '\n',
    )

    const chunks = chunkMarkdown(table, 400)
    expect(chunks.length).toBeGreaterThan(2)

    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(400)
      const fenceLines = chunk.match(/^```/gm) ?? []
      expect(fenceLines.length % 2).toBe(0)
      // Must never produce an empty ```text\n``` code block
      expect(chunk).not.toContain('```text\n```')
    }

    // Every table row stays intact (no mid-row line split)
    const reconstructedRows = chunks
      .join('\n')
      .split('\n')
      .filter(l => l.startsWith('| #'))
    expect(reconstructedRows).toEqual(rows)
    expect(chunks[chunks.length - 1]).toContain('Trailing note.')
  })
})
