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

async function handleImage(request) {
  const started = Date.now()
  const bytes = await readFile(request.path)
  const result = await engine.recognizeEncoded(bytes)
  const lines = imageText(result)
  return {
    kind: 'image',
    text: lines.join('\n'),
    lineCount: lines.length,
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
