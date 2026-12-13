// dsh-ocr-light worker: runs the light-ocr (PP-OCRv6 ONNX) engine in a
// separate Node process. The Harness host may be Electron, where the native
// onnxruntime addon is not loadable; this worker always uses a plain Node
// binary so OCR can never take the host process down.
//
// Protocol: newline-delimited JSON on stdin/stdout.
//   <- {"type":"ready","version":"0.5.9","pdf":true}
//   -> {"id":1,"op":"image","path":"C:/x.png"}
//   -> {"id":2,"op":"pdf","path":"C:/x.pdf","dpi":150,"ranges":[{"start":1,"end":3}]}
//   <- {"id":1,"ok":true,"result":{...}}
//   <- {"id":1,"ok":false,"error":"..."}

import { readFile } from 'node:fs/promises'
import readline from 'node:readline'
import { createEngine, createDocumentEngine, getVersion, hasPdfSupport } from '@arcships/light-ocr'

let engine = null
let documentEngine = null
let version = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

async function init(provider) {
  const options = provider && provider !== 'auto' ? { execution: { provider } } : undefined
  engine = await createEngine(options)
  documentEngine = await createDocumentEngine({ engine })
  version = getVersion()
}

function imageText(result) {
  const lines = Array.isArray(result?.lines) ? result.lines : []
  return lines.map((line) => line.text ?? '').filter((text) => text.trim() !== '')
}

function quadArea(box) {
  if (!Array.isArray(box) || box.length < 3) return 0
  let twice = 0
  for (let i = 0; i < box.length; i += 1) {
    const a = box[i]
    const b = box[(i + 1) % box.length]
    if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(b.y)) return 0
    twice += a.x * b.y - b.x * a.y
  }
  return Math.abs(twice) / 2
}

// 版面指标：给宿主侧的「这张图是不是一整页文字」判断用。
//   characters  去空白后的字数
//   meanConfidence 平均识别置信度（照片、手写会明显偏低）
//   coverage    所有文字行的外接四边形面积 / 全图面积，反映「字占了多少版面」
//   textBBoxRatio  所有文字行的总包围盒面积 / 全图面积（版面占满=截图/扫描页）
//   maxGapRatio 相邻行之间最大竖向空隙 / 图高（大块空白常常就是插图/表格的位置）
//   holeRatio   文字包围盒内部、32×32 网格里没有任何文字行覆盖的格子占比
function textBBox(lines) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const line of lines) {
    if (!Array.isArray(line.box)) continue
    for (const point of line.box) {
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue
      minX = Math.min(minX, point.x)
      maxX = Math.max(maxX, point.x)
      minY = Math.min(minY, point.y)
      maxY = Math.max(maxY, point.y)
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

function rowRanges(lines) {
  const rows = []
  for (const line of lines) {
    if (!Array.isArray(line.box)) continue
    const ys = line.box.map((point) => Number(point?.y)).filter((value) => Number.isFinite(value))
    if (ys.length === 0) continue
    rows.push({ top: Math.min(...ys), bottom: Math.max(...ys) })
  }
  return rows.sort((a, b) => a.top - b.top)
}

function maxVerticalGapRatio(rows, pageHeight) {
  if (rows.length < 2 || !(pageHeight > 0)) return null
  let gap = 0
  for (let i = 1; i < rows.length; i += 1) {
    gap = Math.max(gap, rows[i].top - rows[i - 1].bottom)
  }
  return Math.max(0, gap) / pageHeight
}

const HOLE_GRID = 32

function holeRatio(lines, bbox, width, height) {
  if (!bbox || !(width > 0) || !(height > 0)) return null
  const cells = HOLE_GRID
  const covered = new Uint8Array(cells * cells)
  for (const line of lines) {
    if (!Array.isArray(line.box)) continue
    const xs = line.box.map((point) => Number(point?.x)).filter((value) => Number.isFinite(value))
    const ys = line.box.map((point) => Number(point?.y)).filter((value) => Number.isFinite(value))
    if (xs.length === 0 || ys.length === 0) continue
    const x0 = Math.max(0, Math.floor((Math.min(...xs) / width) * cells))
    const x1 = Math.min(cells, Math.ceil((Math.max(...xs) / width) * cells))
    const y0 = Math.max(0, Math.floor((Math.min(...ys) / height) * cells))
    const y1 = Math.min(cells, Math.ceil((Math.max(...ys) / height) * cells))
    for (let gy = y0; gy < y1; gy += 1) {
      for (let gx = x0; gx < x1; gx += 1) covered[gy * cells + gx] = 1
    }
  }
  const bx0 = Math.max(0, Math.floor((bbox.x / width) * cells))
  const bx1 = Math.min(cells, Math.ceil(((bbox.x + bbox.width) / width) * cells))
  const by0 = Math.max(0, Math.floor((bbox.y / height) * cells))
  const by1 = Math.min(cells, Math.ceil(((bbox.y + bbox.height) / height) * cells))
  let inside = 0
  let empty = 0
  for (let gy = by0; gy < by1; gy += 1) {
    for (let gx = bx0; gx < bx1; gx += 1) {
      inside += 1
      if (covered[gy * cells + gx] === 0) empty += 1
    }
  }
  return inside === 0 ? null : empty / inside
}

function layoutStats(lines, width, height) {
  const texts = lines.map((line) => line.text ?? '').filter((text) => text.trim() !== '')
  const characters = texts.join('').replace(/\s+/gu, '').length
  const confidences = lines
    .map((line) => Number(line.confidence))
    .filter((value) => Number.isFinite(value))
  const meanConfidence = confidences.length === 0
    ? null
    : confidences.reduce((sum, value) => sum + value, 0) / confidences.length
  const textArea = lines.reduce((sum, line) => sum + quadArea(line.box), 0)
  const page = Number(width) > 0 && Number(height) > 0 ? Number(width) * Number(height) : 0
  const box = textBBox(lines)
  return {
    characters,
    meanConfidence,
    coverage: page > 0 ? Math.min(1, textArea / page) : null,
    textBBoxRatio: page > 0 && box ? Math.min(1, (box.width * box.height) / page) : null,
    maxGapRatio: maxVerticalGapRatio(rowRanges(lines), Number(height)),
    holeRatio: holeRatio(lines, box, Number(width), Number(height)),
  }
}

async function handleImage(request) {
  const started = Date.now()
  const bytes = await readFile(request.path)
  const result = await engine.recognizeEncoded(bytes)
  const lines = Array.isArray(result?.lines) ? result.lines : []
  const text = imageText(result)
  const stats = layoutStats(lines, result?.imageWidth, result?.imageHeight)
  return {
    kind: 'image',
    text: text.join('\n'),
    lineCount: text.length,
    characters: stats.characters,
    meanConfidence: stats.meanConfidence,
    coverage: stats.coverage,
    textBBoxRatio: stats.textBBoxRatio,
    maxGapRatio: stats.maxGapRatio,
    holeRatio: stats.holeRatio,
    width: Number.isFinite(Number(result?.imageWidth)) ? Number(result.imageWidth) : null,
    height: Number.isFinite(Number(result?.imageHeight)) ? Number(result.imageHeight) : null,
    elapsedMs: Date.now() - started,
    engine: `ppocrv6-small ${version ?? ''}`.trim(),
  }
}

async function handlePdf(request) {
  const started = Date.now()
  const dpi = Number.isInteger(request.dpi) ? request.dpi : 150
  const ranges = Array.isArray(request.ranges) && request.ranges.length > 0
    ? request.ranges
    : [undefined]
  const pages = []
  for (const range of ranges) {
    const options = { dpi }
    if (range) options.pageRange = range
    for await (const page of documentEngine.recognizePdf(request.path, options)) {
      const lines = Array.isArray(page.lines) ? page.lines.map((line) => line.text ?? '') : []
      pages.push({ index: Number(page.index ?? 0), text: lines.filter((t) => t.trim() !== '').join('\n'), lineCount: lines.length })
      if (Number.isInteger(request.maxPages) && pages.length >= request.maxPages) break
    }
    if (Number.isInteger(request.maxPages) && pages.length >= request.maxPages) break
  }
  return {
    kind: 'pdf',
    pages,
    pageCount: pages.length,
    elapsedMs: Date.now() - started,
    engine: `ppocrv6-small ${version ?? ''}`.trim(),
  }
}

async function dispatch(request) {
  if (request.op === 'image') return handleImage(request)
  if (request.op === 'pdf') return handlePdf(request)
  throw new Error(`unknown op: ${request.op}`)
}

async function main() {
  const provider = process.argv[2] ?? 'auto'
  process.on('uncaughtException', (error) => {
    send({ type: 'fatal', error: errorMessage(error) })
    process.exit(1)
  })
  process.on('unhandledRejection', (error) => {
    send({ type: 'fatal', error: errorMessage(error) })
    process.exit(1)
  })

  await init(provider)
  send({ type: 'ready', version, pdf: hasPdfSupport() })

  const input = readline.createInterface({ input: process.stdin, terminal: false })
  let chain = Promise.resolve()
  input.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let request
    try {
      request = JSON.parse(trimmed)
    } catch (error) {
      send({ type: 'fatal', error: `bad request: ${errorMessage(error)}` })
      return
    }
    chain = chain
      .then(() => dispatch(request))
      .then((result) => send({ id: request.id, ok: true, result }))
      .catch((error) => send({ id: request.id, ok: false, error: errorMessage(error) }))
  })
  input.on('close', () => process.exit(0))
}

main().catch((error) => {
  send({ type: 'fatal', error: errorMessage(error) })
  process.exit(1)
})
