export type ColumnAlign = 'left' | 'center' | 'right'

interface FenceState {
  char: '`' | '~'
  length: number
}

interface ParsedTable {
  headers: string[]
  alignments: ColumnAlign[]
  rows: string[][]
  endLineIndex: number
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/
const DELIMITER_CELL_RE = /^:?-{1,}:?$/

function matchFenceOpen(line: string): FenceState | null {
  const m = line.match(FENCE_OPEN_RE)
  if (!m) return null
  const marker = m[1]!
  const info = m[2] ?? ''
  const char = marker[0] as '`' | '~'
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null
  return { char, length: marker.length }
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const trimmed = line.replace(/^[ \t]{0,3}/, '').trimEnd()
  if (trimmed.length < fence.length) return false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fence.char) return false
  }
  return true
}

function unescapeTablePipes(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      if (text[i + 1] === '|') {
        out += '|'
        i++
        continue
      }
      out += text[i]! + text[i + 1]!
      i++
      continue
    }
    out += text[i]!
  }
  return out
}

/**
 * Splits a GFM pipe table line into raw cell strings, respecting `\|` escapes
 * and optional leading/trailing pipes. Returns null if the line is not a pipe row.
 */
function splitTableRow(rawLine: string): string[] | null {
  // Reject 4-space or tab-indented code block lines.
  if (/^(?: {4}|\t)/.test(rawLine)) return null
  const line = rawLine.trim()
  if (!line) return null

  const pipeIndices: number[] = []
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '|') {
      pipeIndices.push(i)
    }
  }

  if (pipeIndices.length === 0) return null

  const hasLeadingPipe = pipeIndices[0] === 0
  if (hasLeadingPipe && pipeIndices.length === 1 && line.length === 1) {
    return null
  }
  const hasTrailingPipe =
    pipeIndices[pipeIndices.length - 1] === line.length - 1 &&
    !(hasLeadingPipe && pipeIndices.length === 1)

  const start = hasLeadingPipe ? 1 : 0
  const end = hasTrailingPipe ? line.length - 1 : line.length

  const cells: string[] = []
  let segStart = start
  for (const pIdx of pipeIndices) {
    if (pIdx < start || pIdx >= end) continue
    cells.push(unescapeTablePipes(line.slice(segStart, pIdx)).trim())
    segStart = pIdx + 1
  }
  cells.push(unescapeTablePipes(line.slice(segStart, end)).trim())

  return cells
}

function parseAlignments(rawLine: string): ColumnAlign[] | null {
  const cells = splitTableRow(rawLine)
  if (!cells || cells.length === 0) return null

  const alignments: ColumnAlign[] = []
  for (const cell of cells) {
    if (!DELIMITER_CELL_RE.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) {
      alignments.push('center')
    } else if (right) {
      alignments.push('right')
    } else {
      alignments.push('left')
    }
  }
  return alignments
}

function tryParseTable(lines: string[], startIndex: number): ParsedTable | null {
  if (startIndex + 1 >= lines.length) return null

  const headerLine = lines[startIndex]!
  const sepLine = lines[startIndex + 1]!

  const headers = splitTableRow(headerLine)
  if (!headers || headers.length === 0) return null

  const alignments = parseAlignments(sepLine)
  if (!alignments || alignments.length !== headers.length) return null

  const rows: string[][] = []
  let idx = startIndex + 2
  while (idx < lines.length) {
    const line = lines[idx]!
    if (!line.trim()) break
    if (matchFenceOpen(line)) break
    const row = splitTableRow(line)
    if (!row) break
    rows.push(row)
    idx++
  }

  return {
    headers,
    alignments,
    rows,
    endLineIndex: idx - 1,
  }
}

/**
 * Strips common inline Markdown syntax from a table cell so it renders cleanly
 * inside a monospace ```text code block, while preserving code span contents
 * and snake_case identifiers. Supports `<br>` as multi-line cell breaks.
 */
function formatCellLines(rawCell: string): string[] {
  const codeSpans: string[] = []
  const placeholderFor = (i: number) => `\uE000${i}\uE001`

  // 1. Protect inline code spans so their inner punctuation is never stripped.
  let text = ''
  for (let i = 0; i < rawCell.length; ) {
    if (rawCell[i] === '\\' && i + 1 < rawCell.length) {
      text += rawCell[i]! + rawCell[i + 1]!
      i += 2
      continue
    }
    if (rawCell[i] === '`') {
      let tickCount = 0
      while (i + tickCount < rawCell.length && rawCell[i + tickCount] === '`') {
        tickCount++
      }
      const closer = '`'.repeat(tickCount)
      let searchFrom = i + tickCount
      let closeIdx = -1
      while (searchFrom < rawCell.length) {
        const cand = rawCell.indexOf(closer, searchFrom)
        if (cand === -1) break
        const beforeIsTick = cand > 0 && rawCell[cand - 1] === '`'
        const afterIsTick =
          cand + tickCount < rawCell.length && rawCell[cand + tickCount] === '`'
        if (!beforeIsTick && !afterIsTick) {
          closeIdx = cand
          break
        }
        searchFrom = cand + 1
      }

      if (closeIdx !== -1) {
        let code = rawCell.slice(i + tickCount, closeIdx)
        // CommonMark: strip one leading + trailing space if both present and not all spaces.
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        const spanIdx = codeSpans.length
        codeSpans.push(code)
        text += placeholderFor(spanIdx)
        i = closeIdx + tickCount
        continue
      }
    }
    text += rawCell[i]!
    i++
  }

  // 2. Clean non-code markdown markers.
  text = text
    // HTML line breaks -> physical sub-lines inside the cell
    .replace(/<br\s*\/?>/gi, '\n')
    // Images: ![alt](url) -> alt
    .replace(/!\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)/g, '$1')
    // Links: [label](url) -> label (fallback to url if label is empty)
    .replace(
      /\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g,
      (_m, label: string, url: string) => (label.trim() ? label : url),
    )
    // Autolinks: <https://...> or <mailto:...>
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/gi, '$1')
    // Strikethrough: ~~text~~
    .replace(/~~([^\s~](?:[^~]*[^\s~])?)~~/g, '$1')
    // Bold + italic: ***text***
    .replace(/\*\*\*([^\s*](?:[^*]*[^\s*])?)\*\*\*/g, '$1')
    // Bold: **text**
    .replace(/\*\*([^\s*](?:[^*]*[^\s*])?)\*\*/g, '$1')
    // Italic: *text*
    .replace(/(?<!\*)\*([^\s*](?:[^*]*[^\s*])?)\*(?!\*)/g, '$1')
    // Underline / bold: __text__ (only outside identifiers)
    .replace(/(?<![\w\\])__([^\s_](?:[^_]*[^\s_])?)__(?![\w])/g, '$1')
    // Italic: _text_ (only outside identifiers like snake_case)
    .replace(/(?<![\w\\])_([^\s_](?:[^_]*[^\s_])?)_(?![\w])/g, '$1')
    // Remaining markdown backslash escapes
    .replace(/\\([\\*_{}[\]()#+\-.!~`>])/g, '$1')

  // 3. Restore unwrapped code span contents.
  text = text.replace(/\uE000(\d+)\uE001/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? '')

  // 4. Prevent embedded triple-backticks from closing the outer ```text fence.
  text = text.replace(/`{3,}/g, match => match.split('').join('\u200B'))

  return text.split('\n').map(sub => sub.replace(/[ \t]+/g, ' ').trim())
}

function displayWidth(text: string): number {
  if (typeof Bun !== 'undefined' && typeof Bun.stringWidth === 'function') {
    return Bun.stringWidth(text)
  }
  return text.length
}

function padCell(text: string, width: number, align: ColumnAlign): string {
  const pad = Math.max(0, width - displayWidth(text))
  if (pad === 0) return text
  if (align === 'right') return ' '.repeat(pad) + text
  if (align === 'center') {
    const left = Math.floor(pad / 2)
    const right = pad - left
    return ' '.repeat(left) + text + ' '.repeat(right)
  }
  return text + ' '.repeat(pad)
}

function renderAsciiTable(table: ParsedTable): string {
  const colCount = Math.max(
    table.headers.length,
    ...table.rows.map(r => r.length),
  )

  const alignments: ColumnAlign[] = []
  for (let c = 0; c < colCount; c++) {
    alignments.push(table.alignments[c] ?? 'left')
  }

  const normalizeRow = (cells: string[]): string[][] => {
    const out: string[][] = []
    for (let c = 0; c < colCount; c++) {
      out.push(formatCellLines(cells[c] ?? ''))
    }
    return out
  }

  const headerCells = normalizeRow(table.headers)
  const bodyRows = table.rows.map(normalizeRow)

  const widths = new Array<number>(colCount).fill(1)
  const updateWidths = (row: string[][]) => {
    for (let c = 0; c < colCount; c++) {
      for (const line of row[c]!) {
        const w = displayWidth(line)
        if (w > widths[c]!) widths[c] = w
      }
    }
  }
  updateWidths(headerCells)
  for (const row of bodyRows) updateWidths(row)

  const border = `+${widths.map(w => '-'.repeat(w + 2)).join('+')}+`

  const renderLogicalRow = (row: string[][]): string[] => {
    const lineCount = Math.max(1, ...row.map(lines => lines.length))
    const rendered: string[] = []
    for (let l = 0; l < lineCount; l++) {
      const cols: string[] = []
      for (let c = 0; c < colCount; c++) {
        const cellLine = row[c]![l] ?? ''
        cols.push(` ${padCell(cellLine, widths[c]!, alignments[c]!)} `)
      }
      rendered.push(`|${cols.join('|')}|`)
    }
    return rendered
  }

  const out: string[] = [
    '```text',
    border,
    ...renderLogicalRow(headerCells),
    border,
  ]

  if (bodyRows.length > 0) {
    for (const row of bodyRows) {
      out.push(...renderLogicalRow(row))
    }
    out.push(border)
  }

  out.push('```')
  return out.join('\n')
}

/**
 * Converts standard GFM Markdown pipe tables outside of fenced code blocks into
 * aligned monospace ASCII tables wrapped in ```text code blocks for Discord.
 */
export function formatMarkdownTables(text: string): string {
  if (!text || !text.includes('|')) return text

  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let activeFence: FenceState | null = null
  let converted = false

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!

    if (activeFence) {
      out.push(line)
      if (isFenceClose(line, activeFence)) {
        activeFence = null
      }
      i++
      continue
    }

    const opened = matchFenceOpen(line)
    if (opened) {
      activeFence = opened
      out.push(line)
      i++
      continue
    }

    const table = tryParseTable(lines, i)
    if (table) {
      out.push(renderAsciiTable(table))
      converted = true
      i = table.endLineIndex + 1
      continue
    }

    out.push(line)
    i++
  }

  return converted ? out.join('\n') : text
}
