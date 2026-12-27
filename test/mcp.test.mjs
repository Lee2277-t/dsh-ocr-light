import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import { parsePageRanges } from '../page-ranges.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const mcpScript = path.join(repoRoot, 'bin', 'mcp-server.mjs')

function sendNdjson(messages) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'
  const res = spawnSync(process.execPath, [mcpScript], { input, encoding: 'utf8', timeout: 10000 })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

function parseFramed(buf) {
  const out = []
  let off = 0
  while (off < buf.length) {
    const sep = buf.indexOf('\r\n\r\n', off)
    if (sep < 0) break
    const header = buf.subarray(off, sep).toString('ascii')
    const len = Number(/Content-Length:\s*(\d+)/i.exec(header)[1])
    out.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')))
    off = sep + 4 + len
  }
  return out
}

describe('universal stdio MCP server (bin/mcp-server.mjs)', () => {
  test('NDJSON: initialize, tools/list, ocr_status (lazy worker), unknown tool', () => {
    const replies = sendNdjson([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ocr_status', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ])
    assert.equal(replies.length, 4)
    assert.equal(replies[0].result.serverInfo.name, 'dsh-ocr-light')
    assert.deepEqual(replies[1].result.tools.map((t) => t.name).sort(), ['ocr_image', 'ocr_pdf', 'ocr_status'])
    const status = JSON.parse(replies[2].result.content[0].text)
    assert.equal(status.server.name, 'dsh-ocr-light')
    assert.equal(status.worker.running, false)
    assert.equal(replies[3].error.code, -32602)
  })

  test('shared page ranges reject unsafe numbers and do not start an OCR worker on invalid input', () => {
    assert.deepEqual(parsePageRanges('1-3, 5'), [{ start: 1, end: 3 }, { start: 5, end: 5 }])
    assert.deepEqual(parsePageRanges(''), [])
    const invalid = [0, ',', '9007199254740992-9007199254740993', '3-1']
    for (const page of invalid) assert.throws(() => parsePageRanges(page), /Invalid page/)
    const calls = invalid.map((pages, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call',
      params: { name: 'ocr_pdf', arguments: { path: 'synthetic.pdf', pages } } }))
    calls.push({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'ocr_status', arguments: {} } })
    const replies = sendNdjson(calls)
    assert.equal(replies.length, invalid.length + 1)
    for (const reply of replies.slice(0, -1)) {
      assert.equal(reply.result.isError, true)
      assert.match(reply.result.content[0].text, /Invalid page/)
    }
    assert.equal(JSON.parse(replies.at(-1).result.content[0].text).worker.running, false)
  })

  test('Content-Length framing works identically', () => {
    const input = Buffer.concat([
      frame({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      frame({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    ])
    const res = spawnSync(process.execPath, [mcpScript], { input })
    assert.equal(res.status, 0)
    const replies = parseFramed(res.stdout)
    assert.equal(replies.length, 2)
    assert.equal(replies[0].id, 10)
    assert.equal(replies[0].result.protocolVersion, '2024-11-05')
    assert.equal(replies[1].id, 11)
  })
})
