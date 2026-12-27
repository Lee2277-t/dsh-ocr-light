// Shared page-range parser for DSH and the universal offline MCP entry.
export function parsePageRanges(spec) {
  if (spec === undefined || spec === null || String(spec).trim() === '') return []
  const ranges = []
  for (const part of String(spec).split(',')) {
    const piece = part.trim()
    if (!piece) continue
    const match = /^(\d+)\s*(?:-\s*(\d+))?$/.exec(piece)
    if (!match) throw new Error(`Invalid pages spec / 页码格式不对：${piece}`)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : start
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new Error(`Invalid page range / 页码范围不对：${piece}`)
    }
    ranges.push({ start, end })
  }
  if (!ranges.length) throw new Error('Invalid pages spec / 页码不能为空逗号')
  return ranges
}
