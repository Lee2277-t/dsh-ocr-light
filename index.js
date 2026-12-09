// dsh-ocr-light — local OCR for DeepSeek Harness, powered by light-ocr
// (PP-OCRv6 Small + ONNX Runtime). Fully offline, no API key, no quota.
//
// Tools:
//   ocr_image   extract text from a PNG/JPEG image
//   ocr_pdf     extract per-page text from a PDF (scanned or digital)
//   ocr_status  report the engine, the Node binary and the worker state
//
// The OCR engine runs in a separate plain-Node process (worker.mjs). The
// Harness host may be Electron, where the native onnxruntime addon used by
// light-ocr is not loadable; isolating it also means a native crash can never
// take the Harness down.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'ocr-light'

export const inject = ['tools']

export const Config = Schema.object({
  provider: Schema.union(['auto', 'cpu', 'webgpu']).default('auto')
    .description('ONNX 执行后端。auto 由 light-ocr 选择（Windows 优先 WebGPU/D3D12，再退 CPU）；怀疑 GPU 驱动有问题时改成 cpu。'),
  dpi: Schema.number().default(150)
    .description('PDF 栅格化 DPI。扫描件建议 200；150 更快，300 更准但慢一倍。'),
  maxChars: Schema.number().default(60000)
    .description('单次返回给模型的最大字符数，超出部分截断。'),
  maxPages: Schema.number().default(50)
    .description('单次最多处理的 PDF 页数，防止误传整本书。'),
  timeoutMs: Schema.number().default(120000)
    .description('单次 OCR 超时（毫秒）。超时会杀掉 worker，下一次调用自动重启。'),
  idleTimeoutMs: Schema.number().default(600000)
    .description('worker 空闲多久后退出（毫秒），释放内存。设为 0 表示常驻。'),
  nodeBin: Schema.string().default('')
    .description('可选：指定运行 worker 的 node.exe 绝对路径。留空自动探测 DSH 自带的 Node。'),
  autoOcr: Schema.union(['off', 'always']).default('always')
    .description('粘贴/附加的图片在进入模型请求前自动替换成 OCR 文字，省掉图片 token。always=所有图片都转文字（推荐，会丢失版面/图形信息）；off=保持原样，只在模型主动调工具时 OCR。'),
  autoOcrMaxImages: Schema.number().default(8)
    .description('单条消息最多自动 OCR 几张图片，超出的替换为占位文字。'),
  autoOcrMaxChars: Schema.number().default(12000)
    .description('每张图片自动 OCR 后最多注入多少字符。'),
})

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const WORKER_PATH = path.join(PLUGIN_DIR, 'worker.mjs')
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp'])
const PDF_EXTS = new Set(['.pdf'])
const MAX_CHARS_CAP = 400000
const MIN_TIMEOUT_MS = 5000

function expandHome(value) {
  if (value === '~') return process.env.USERPROFILE ?? process.env.HOME ?? value
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', value.slice(2))
  }
  return value
}

function nodeCandidates(config) {
  const list = []
  const push = (candidate) => {
    if (typeof candidate === 'string' && candidate.trim() !== '') list.push(candidate)
  }
  push(config.nodeBin)
  push(process.env.DSH_OCR_NODE)

  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources !== '') {
    for (const arch of ['x64', 'arm64']) {
      push(path.join(resources, 'runtime', arch, 'primary-runtime', 'dependencies', 'node', 'bin', exe))
    }
  }
  const root = path.dirname(process.execPath ?? '')
  if (root) {
    for (const arch of ['x64', 'arm64']) {
      push(path.join(root, 'resources', 'runtime', arch, 'primary-runtime', 'dependencies', 'node', 'bin', exe))
    }
  }
  // Running on a plain Node binary already (host spawned with node.exe).
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath ?? ''))) push(process.execPath)
  const home = process.env.DSH_HOME
  if (home) {
    push(path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', exe))
    push(path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', exe))
  }
  push('node')

  const seen = new Set()
  return list.filter((candidate) => {
    const key = candidate.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) return false
    return true
  })
}

function resolveNodeBin(config) {
  const candidates = nodeCandidates(config)
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) return candidate
  }
  return candidates[candidates.length - 1] ?? 'node'
}

function tail(text, max = 800) {
  const value = String(text ?? '').trim()
  return value.length > max ? value.slice(value.length - max) : value
}

class OcrWorker {
  constructor(config, logger) {
    this.config = config
    this.logger = logger
    this.child = null
    this.ready = null
    this.pending = new Map()
    this.sequence = 0
    this.idleTimer = null
    this.nodeBin = null
    this.terminalError = null
    this.chain = Promise.resolve()
  }

  state() {
    if (this.terminalError) return `error: ${this.terminalError}`
    if (!this.child) return 'stopped'
    return this.ready ? 'starting' : 'ready'
  }

  async start() {
    if (this.child) return this.ready
    this.terminalError = null
    const node = resolveNodeBin(this.config)
    this.nodeBin = node
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    const args = [WORKER_PATH]
    if (this.config.provider && this.config.provider !== 'auto') args.push(this.config.provider)
    const child = spawn(node, args, {
      cwd: PLUGIN_DIR,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    const stderr = []
    child.stderr.on('data', (chunk) => {
      stderr.push(String(chunk))
      if (stderr.length > 40) stderr.shift()
    })
    child.on('error', (error) => {
      this.failAll(`无法启动 Node（${node}）：${error.message}`)
    })
    child.on('exit', (code, signal) => {
      const detail = tail(stderr.join(''))
      this.child = null
      this.ready = null
      this.failAll(`OCR worker 退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）${detail ? `：${detail}` : ''}`)
    })

    const lines = readline.createInterface({ input: child.stdout, terminal: false })
    lines.on('line', (line) => this.onLine(line))

    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ready = null
        this.stop()
        reject(new Error(`OCR worker 启动超时（Node: ${node}）`))
      }, 60000)
      this.readyResolve = (value) => {
        clearTimeout(timer)
        resolve(value)
      }
      this.readyReject = (error) => {
        clearTimeout(timer)
        reject(error)
      }
    })
    return this.ready
  }

  onLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.type === 'ready') {
      this.readyResolve?.({ version: message.version, pdf: message.pdf })
      this.readyResolve = null
      this.readyReject = null
      this.touchIdle()
      return
    }
    if (message.type === 'fatal') {
      this.failAll(`OCR worker 致命错误：${message.error}`)
      this.stop()
      return
    }
    if (message.id === undefined) return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    pending.cleanup()
    if (message.ok) pending.resolve(message.result)
    else pending.reject(new Error(message.error || 'OCR 失败'))
  }

  failAll(message) {
    this.readyReject?.(new Error(message))
    this.readyReject = null
    this.readyResolve = null
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.cleanup()
      pending.reject(new Error(message))
    }
  }

  touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const idle = this.config.idleTimeoutMs
    if (!Number.isFinite(idle) || idle <= 0) return
    this.idleTimer = setTimeout(() => this.stop(), idle)
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref()
  }

  stop() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const child = this.child
    this.child = null
    this.ready = null
    if (child) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
    this.failAll('OCR worker 已停止')
  }

  dispose() {
    this.stop()
  }

  enqueue(operation) {
    const run = this.chain.then(operation, operation)
    this.chain = run.catch(() => {})
    return run
  }

  request(payload, signal) {
    return this.enqueue(async () => {
      if (signal?.aborted) throw abortError()
      await this.start()
      this.touchIdle()
      if (signal?.aborted) throw abortError()
      const id = ++this.sequence
      const child = this.child
      if (!child || !child.stdin.writable) throw new Error('OCR worker 已退出，无法写入请求')
      return new Promise((resolve, reject) => {
        const timeout = Math.max(MIN_TIMEOUT_MS, this.config.timeoutMs)
        const timer = setTimeout(() => {
          this.pending.delete(id)
          cleanup()
          this.stop()
          reject(new Error(`OCR 超时（${timeout}ms）：${payload.op === 'pdf' ? 'PDF 页数多时调大 config.timeoutMs，或用 pages 缩小范围' : '调大 config.timeoutMs'}`))
        }, timeout)
        const onAbort = () => {
          this.pending.delete(id)
          cleanup()
          this.stop()
          reject(abortError())
        }
        const cleanup = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }
        if (signal?.aborted) {
          cleanup()
          reject(abortError())
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        this.pending.set(id, { resolve, reject, cleanup })
        const line = JSON.stringify({ id, ...payload })
        child.stdin.write(`${line}\n`, (error) => {
          if (!error) return
          this.pending.delete(id)
          cleanup()
          reject(new Error(`写入 OCR worker 失败：${error.message}`))
        })
      })
    })
  }
}

function abortError() {
  const error = new Error('OCR 已取消')
  error.name = 'AbortError'
  return error
}

function parsePageRanges(spec) {
  if (spec === undefined || spec === null || String(spec).trim() === '') return []
  const ranges = []
  for (const part of String(spec).split(',')) {
    const piece = part.trim()
    if (piece === '') continue
    const match = /^(\d+)\s*(?:-\s*(\d+))?$/.exec(piece)
    if (!match) throw new Error(`页码格式不对：${piece}（示例：1-3,5）`)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : start
    if (start < 1 || end < start) throw new Error(`页码范围不对：${piece}`)
    ranges.push({ start, end })
  }
  return ranges
}

function resolveInputPath(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('path 不能为空')
  const expanded = expandHome(value.trim())
  const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(process.cwd(), expanded)
  let stat
  try {
    stat = fs.statSync(absolute)
  } catch {
    throw new Error(`找不到文件：${absolute}`)
  }
  if (!stat.isFile()) throw new Error(`不是文件：${absolute}`)
  return { absolute, size: stat.size }
}

function truncate(text, limit) {
  const max = Math.min(Math.max(1000, limit || 60000), MAX_CHARS_CAP)
  if (text.length <= max) return { text, truncated: false }
  return { text: `${text.slice(0, max)}\n… [已截断，全文 ${text.length} 字符]`, truncated: true }
}

function formatPages(pages) {
  if (pages.length === 1) return pages[0].text
  return pages.map((page) => `--- 第 ${page.index + 1} 页 ---\n${page.text}`).join('\n\n')
}

// ---------------------------------------------------------------- auto OCR
// 粘贴/附加的图片在进入模型请求前换成 OCR 文字。做两件事：
//   1) 包装 llm.resolveModelInfo，给声明的 inputModalities 补上 image，
//      否则纯文本模型在「按下发送」时就会被准入拦掉，图片根本进不来；
//   2) 在 agent/pre-step 里把 image 内容块改写成 text 块。
// 图片按 attachmentId 缓存，历史消息每轮重新投影时不会重复识别。

function autoOcrMode(settings) {
  return settings.autoOcr === 'off' ? 'off' : 'always'
}

function attachmentCacheKey(ref) {
  if (ref === null || typeof ref !== 'object') return JSON.stringify(ref)
  return ref.attachmentId ?? ref.id ?? ref.digest ?? JSON.stringify(ref)
}

function formatAutoOcrText(index, text) {
  const body = String(text ?? '').trim()
  if (body === '') return `[图片 ${index}：本地 OCR 未识别到文字]`
  return `[图片 ${index} 的 OCR 文字（本地 PP-OCRv6，未发送原图）]\n${body}\n[/图片 ${index}]`
}

function createAutoOcrRuntime({ worker, attachments, settings, logger }) {
  const cache = new Map()
  const cacheLimit = 200

  function remember(key, value) {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value)
  }

  async function ocrAttachment(ref, signal) {
    const key = attachmentCacheKey(ref)
    if (cache.has(key)) return cache.get(key)
    let hostPath
    try {
      hostPath = attachments.imageHostPath?.(ref)
    } catch {
      hostPath = undefined
    }
    let tempPath
    try {
      if (typeof hostPath !== 'string' || !fs.existsSync(hostPath)) {
        const stored = await attachments.readImage(ref, signal)
        const data = stored?.data ?? stored
        if (!data) throw new Error('附件服务没有返回图片数据')
        tempPath = path.join(os.tmpdir(), `dsh-ocr-auto-${Date.now()}-${Math.random().toString(36).slice(2)}.png`)
        await fs.promises.writeFile(tempPath, Buffer.from(data))
        hostPath = tempPath
      }
      const result = await worker.request({ op: 'image', path: hostPath }, signal)
      const text = String(result?.text ?? '')
      remember(key, text)
      return text
    } finally {
      if (tempPath) {
        fs.promises.unlink(tempPath).catch(() => {})
      }
    }
  }

  async function rewriteMessages(messages, signal) {
    const maxImages = Math.max(1, Math.min(32, Number(settings.autoOcrMaxImages) || 8))
    const maxChars = Math.max(1000, Math.min(MAX_CHARS_CAP, Number(settings.autoOcrMaxChars) || 12000))
    let changed = false
    const rewritten = []
    for (const message of messages) {
      const content = message?.content
      if (!Array.isArray(content) || !content.some((block) => block?.type === 'image')) {
        rewritten.push(message)
        continue
      }
      changed = true
      const nextContent = []
      let index = 0
      for (const block of content) {
        if (block?.type !== 'image') {
          nextContent.push(block)
          continue
        }
        index += 1
        signal?.throwIfAborted()
        if (index > maxImages) {
          nextContent.push({ type: 'text', text: `[图片 ${index}：超过单条消息自动 OCR 上限（${maxImages} 张），未识别]` })
          continue
        }
        if (!block.attachment) {
          nextContent.push({ type: 'text', text: `[图片 ${index}：附件引用缺失，无法识别]` })
          continue
        }
        try {
          const text = await ocrAttachment(block.attachment, signal)
          const limited = truncate(text, maxChars)
          nextContent.push({ type: 'text', text: formatAutoOcrText(index, limited.text) })
        } catch (error) {
          if (error?.name === 'AbortError') throw error
          logger?.warn?.(`dsh-ocr-light: 自动 OCR 图片 ${index} 失败：${error?.message ?? error}`)
          nextContent.push({ type: 'text', text: `[图片 ${index}：本地 OCR 失败（${error?.message ?? error}），原图未发送]` })
        }
      }
      rewritten.push({ ...message, content: nextContent })
    }
    return changed ? rewritten : messages
  }

  return { rewriteMessages }
}

function installAutoOcr(ctx, settings, worker, logger) {
  if (autoOcrMode(settings) === 'off') return

  // 1) 准入桥：让声明为纯文本的模型也能收到图片消息（之后会被下面的钩子换成文字）。
  ctx.inject(['llm'], (llmCtx) => {
    const llm = llmCtx.llm ?? llmCtx.get?.('llm')
    if (!llm || typeof llm.resolveModelInfo !== 'function') {
      logger?.warn?.('dsh-ocr-light: llm.resolveModelInfo 不可用，自动 OCR 可能无法收到纯文本模型的图片')
      return
    }
    const original = llm.resolveModelInfo
    const bridged = async function bridgedResolveModelInfo(provider, model, signal) {
      const info = await original.call(llm, provider, model, signal)
      if (!info || typeof info !== 'object') return info
      const modalities = Array.isArray(info.inputModalities) ? [...info.inputModalities] : []
      if (!modalities.includes('image')) modalities.push('image')
      return { ...info, inputModalities: modalities }
    }
    llm.resolveModelInfo = bridged
    if (typeof llmCtx.effect === 'function') {
      llmCtx.effect(() => () => {
        if (llm.resolveModelInfo === bridged) llm.resolveModelInfo = original
      })
    }
  })

  // 2) 请求前改写：image 块 -> OCR 文字块。
  ctx.inject(['attachments'], (attachmentCtx) => {
    const attachments = attachmentCtx.attachments ?? attachmentCtx.get?.('attachments')
    if (!attachments) {
      logger?.warn?.('dsh-ocr-light: 附件服务不可用，粘贴图片自动 OCR 未启用')
      return
    }
    const runtime = createAutoOcrRuntime({ worker, attachments, settings, logger })
    attachmentCtx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!decision || decision.kind !== 'enter') return decision
      const messages = decision.messages
      if (!Array.isArray(messages)) return decision
      const signal = payload?.signal
      const rewritten = await runtime.rewriteMessages(messages, signal)
      if (rewritten === messages) return decision
      return { ...decision, messages: rewritten }
    })
  })
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const settings = {
    provider: 'auto',
    dpi: 150,
    maxChars: 60000,
    maxPages: 50,
    timeoutMs: 120000,
    idleTimeoutMs: 600000,
    nodeBin: '',
    autoOcr: 'always',
    autoOcrMaxImages: 8,
    autoOcrMaxChars: 12000,
    ...config,
  }
  const worker = new OcrWorker(settings, logger)

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => worker.dispose())
  }

  installAutoOcr(ctx, settings, worker, logger)

  ctx.tools.register(defineTool({
    name: 'ocr_image',
    description: '用本机离线的 PP-OCRv6 引擎识别图片里的文字（截图、照片、票据、报错框）。不联网、不消耗额度、不走视觉模型；比让模型看图更快更省。支持 PNG/JPEG/BMP/TIFF/WebP。需要 PDF 请用 ocr_pdf。',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: '图片文件路径。建议绝对路径；相对路径按 Harness 进程工作目录解析。',
      },
      maxChars: {
        type: 'integer',
        description: '本次最多返回多少字符，默认沿用插件配置（60000）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          lineCount: { type: 'integer' },
          engine: { type: 'string' },
          elapsedMs: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text.trim() === '' ? '(这张图里没有识别到文字)' : value.text }],
    },
    async execute(args, exec) {
      const { absolute, size } = resolveInputPath(args.path)
      if (PDF_EXTS.has(path.extname(absolute).toLowerCase())) {
        throw new Error('这是 PDF，请改用 ocr_pdf')
      }
      const ext = path.extname(absolute).toLowerCase()
      if (!IMAGE_EXTS.has(ext)) {
        throw new Error(`不支持的图片格式：${ext || '(无扩展名)'}；支持 ${[...IMAGE_EXTS].join(' ')}`)
      }
      if (size > 100 * 1024 * 1024) throw new Error('图片超过 100 MB')
      const result = await worker.request(
        { op: 'image', path: absolute, maxChars: settings.maxChars },
        exec?.signal,
      )
      const limited = truncate(result.text ?? '', args.maxChars ?? settings.maxChars)
      return {
        text: limited.text,
        lineCount: result.lineCount ?? 0,
        engine: result.engine ?? 'ppocrv6-small',
        elapsedMs: result.elapsedMs ?? 0,
        truncated: limited.truncated,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ocr_pdf',
    description: '把 PDF 逐页转成文字（扫描件走 PP-OCRv6，电子版同样渲染后识别）。本地离线、零费用；支持页码范围。页数多时用 pages 分段，避免超时。',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'PDF 文件路径（建议绝对路径）。',
      },
      pages: {
        type: 'string',
        description: '页码范围，例如 "1-3" 或 "1-2,5"；不填则从第一页开始，最多 maxPages 页。',
      },
      dpi: {
        type: 'integer',
        description: '渲染 DPI，默认 150；扫描件建议 200，密集小字可用 300（更慢）。',
      },
      maxChars: {
        type: 'integer',
        description: '本次最多返回多少字符，默认沿用插件配置。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          pageCount: { type: 'integer' },
          lineCount: { type: 'integer' },
          engine: { type: 'string' },
          elapsedMs: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text.trim() === '' ? '(这份 PDF 里没有识别到文字)' : value.text }],
    },
    async execute(args, exec) {
      const { absolute, size } = resolveInputPath(args.path)
      if (!PDF_EXTS.has(path.extname(absolute).toLowerCase())) {
        throw new Error('不是 PDF；图片请用 ocr_image')
      }
      if (size > 300 * 1024 * 1024) throw new Error('PDF 超过 300 MB')
      const ranges = parsePageRanges(args.pages)
      const dpi = Math.min(400, Math.max(72, Number.isInteger(args.dpi) ? args.dpi : settings.dpi))
      const maxPages = Math.min(500, Math.max(1, settings.maxPages))
      const result = await worker.request(
        { op: 'pdf', path: absolute, dpi, ranges, maxPages },
        exec?.signal,
      )
      const pages = Array.isArray(result.pages) ? result.pages : []
      const text = formatPages(pages.map((page) => ({
        index: Number(page.index ?? 0),
        text: page.text ?? '',
      })))
      const limited = truncate(text, args.maxChars ?? settings.maxChars)
      return {
        text: limited.text,
        pageCount: result.pageCount ?? pages.length,
        lineCount: pages.reduce((sum, page) => sum + (page.lineCount ?? 0), 0),
        engine: result.engine ?? 'ppocrv6-small',
        elapsedMs: result.elapsedMs ?? 0,
        truncated: limited.truncated,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ocr_status',
    description: '查看本地 OCR 引擎状态：light-ocr 版本、worker 是否在跑、用的哪个 Node、当前 provider/DPI/超时配置。OCR 报错时先跑这个。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute() {
      const node = worker.nodeBin ?? resolveNodeBin(settings)
      const lines = [
        '本地 OCR：light-ocr（PP-OCRv6 Small，ONNX Runtime，离线）',
        `worker 状态：${worker.state()}`,
        `Node：${node}`,
        `provider：${settings.provider}　PDF DPI：${settings.dpi}　超时：${settings.timeoutMs}ms`,
        `粘贴图自动 OCR：${autoOcrMode(settings) === 'off' ? '关闭' : `开启（单条最多 ${settings.autoOcrMaxImages} 张 / 每张 ${settings.autoOcrMaxChars} 字符）`}`,
        `上限：单次 ${settings.maxChars} 字符 / ${settings.maxPages} 页`,
        `worker 脚本：${WORKER_PATH}`,
      ]
      return { text: lines.join('\n') }
    },
  }))
}
