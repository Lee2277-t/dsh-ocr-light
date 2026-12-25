#!/usr/bin/env node
// Universal zero-dependency stdio MCP server for dsh-ocr-light.
// Lazily spawns worker.mjs (plain Node + @arcships/light-ocr) on first OCR call.
// Works with Antigravity, Claude Code, Codex, Cursor, OpenCode, Windsurf, Cline, DSH, etc.

import { spawn } from 'node:child_process'
import readline from 'node:readline'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'dsh-ocr-light', version: '0.5.0' }
const MAX_FRAME_BYTES = 8 * 1024 * 1024
const WORKER_SCRIPT = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'worker.mjs')

const TOOL_LIST = [
  {
    name: 'ocr_image',
    description: 'Extract text locally from a PNG or JPEG image using PP-OCRv6 Small + ONNX Runtime (offline, zero API quota).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to PNG or JPEG image file.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'ocr_pdf',
    description: 'Convert scanned PDF pages to text locally via OCR.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to PDF file.' },
        pages: { type: 'string', description: 'Optional 1-based page ranges, e.g. "1-3,5".' },
        dpi: { type: 'integer', description: 'Render DPI (default 150).' },
        maxPages: { type: 'integer', description: 'Optional maximum number of pages to process.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'ocr_status',
    description: 'Report MCP server version, Node runtime, worker state, and loaded OCR engine info.',
    inputSchema: { type: 'object', properties: {} },
  },
]

function parseRanges(spec) {
  if (!spec || !String(spec).trim()) return []
  const ranges = []
  for (const part of String(spec).split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(trimmed)
    if (!m) throw new Error(`Invalid pages spec: ${trimmed}`)
    const start = Number(m[1])
    const end = m[2] ? Number(m[2]) : start
    if (start < 1 || end < start) throw new Error(`Invalid page range: ${trimmed}`)
    ranges.push({ start, end })
  }
  return ranges
}

let worker = null
let workerReady = null
let workerInfo = { running: false, version: null, pdf: null, lastError: null }
let nextReqId = 1
const pending = new Map()

function ensureWorker() {
  if (worker && workerReady) return workerReady
  workerInfo.running = false
  workerInfo.lastError = null
  const child = spawn(process.execPath, [WORKER_SCRIPT, process.env.OCR_PROVIDER || 'auto'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  worker = child
  const rl = readline.createInterface({ input: child.stdout, terminal: false })
  let readyResolve
  let readyReject
  workerReady = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })

  rl.on('line', (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.type === 'ready') {
      workerInfo = { running: true, version: msg.version ?? null, pdf: msg.pdf ?? null, lastError: null }
      readyResolve(workerInfo)
      return
    }
    if (msg.type === 'fatal') {
      workerInfo.lastError = msg.error ?? 'fatal'
      readyReject(new Error(workerInfo.lastError))
      for (const p of pending.values()) p.reject(new Error(workerInfo.lastError))
      pending.clear()
      return
    }
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.ok) slot.resolve(msg.result)
    else slot.reject(new Error(msg.error ?? 'worker error'))
  })
  child.on('exit', () => {
    worker = null
    workerReady = null
    workerInfo.running = false
    for (const p of pending.values()) p.reject(new Error('OCR worker exited'))
    pending.clear()
  })
  child.on('error', (err) => {
    workerInfo.lastError = err.message
    readyReject(err)
  })
  return workerReady
}

async function callWorker(req) {
  await ensureWorker()
  const id = nextReqId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    worker.stdin.write(`${JSON.stringify({ id, ...req })}\n`)
  })
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'initialize') {
    const pv = PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0]
    return { jsonrpc: '2.0', id, result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_LIST } }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (!TOOL_LIST.some((t) => t.name === name)) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(name ?? '')}` } }
    }
    try {
      if (name === 'ocr_status') {
        const payload = { server: SERVER_INFO, node: process.execPath, nodeVersion: process.version, worker: workerInfo }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: false } }
      }
      if (name === 'ocr_image') {
        const res = await callWorker({ op: 'image', path: String(args.path ?? '') })
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: res.text || '' }], isError: false } }
      }
      const ranges = parseRanges(args.pages)
      const req = { op: 'pdf', path: String(args.path ?? '') }
      if (Number.isInteger(args.dpi)) req.dpi = args.dpi
      if (ranges.length) req.ranges = ranges
      if (Number.isInteger(args.maxPages)) req.maxPages = args.maxPages
      const res = await callWorker(req)
      const text = (res.pages ?? []).map((p) => `--- Page ${p.index + 1} ---\n${p.text}`).join('\n\n')
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } }
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `ERROR: ${String(err?.message ?? err)}` }], isError: true } }
    }
  }
  if (id === undefined) return null
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } }
}

function writeFrame(obj, mode) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  if (mode === 'content-length') {
    process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`)
    process.stdout.write(payload)
  } else {
    process.stdout.write(payload)
    process.stdout.write('\n')
  }
}

let buf = Buffer.alloc(0)
let mode = null
let queue = Promise.resolve()
const enqueue = (raw, m) => {
  queue = queue.then(async () => {
    let msg
    try { msg = JSON.parse(raw) } catch { writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, m); return }
    const resp = await handle(msg)
    if (resp) writeFrame(resp, m)
  }).catch(() => {})
}
function drain() {
  while (buf.length > 0) {
    if (buf.length > MAX_FRAME_BYTES) { buf = Buffer.alloc(0); return }
    if (/^Content-Length:/i.test(buf.subarray(0, Math.min(32, buf.length)).toString('ascii'))) {
      const sep = buf.indexOf('\r\n\r\n')
      const lf = sep < 0 ? buf.indexOf('\n\n') : -1
      const end = sep >= 0 ? sep : lf
      const dl = sep >= 0 ? 4 : 2
      if (end < 0) return
      const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'))
      if (!m) { buf = buf.subarray(end + dl); continue }
      const len = Number(m[1])
      if (buf.length < end + dl + len) return
      const body = buf.subarray(end + dl, end + dl + len).toString('utf8')
      buf = buf.subarray(end + dl + len)
      mode = 'content-length'
      enqueue(body, mode)
      continue
    }
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    const line = buf.subarray(0, nl).toString('utf8').trim()
    buf = buf.subarray(nl + 1)
    if (!line) continue
    mode = mode ?? 'ndjson'
    enqueue(line, mode)
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); drain() })
process.stdin.on('end', () => {
  if (worker) { try { worker.kill() } catch {} }
  const rest = buf.toString('utf8').trim()
  if (rest && !/^Content-Length:/i.test(rest)) enqueue(rest, mode ?? 'ndjson')
})
