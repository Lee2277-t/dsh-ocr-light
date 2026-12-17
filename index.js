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
  autoOcr: Schema.union(['off', 'always', 'smart', 'auto', 'decide']).default('always')
    .description('粘贴/附加的图片在进入模型请求前怎么处理。always=所有图片都转成 OCR 文字（默认，省图片 token，但丢掉版面/图形信息）；smart=模型自己能看图就原图直发，纯文本模型才转文字；auto=模型能看图时再看内容，文字很密（题目、合同、整页文档）才转文字，只是张截图要看画面就原图直发；decide=模型能看图时，由当前会话模型逐图判断送原图、OCR 文字还是两者都送（判定失败回落 auto 规则），纯文本模型一律换文字；off=完全不碰，原图按原样交给模型。'),
  autoOcrMaxImages: Schema.number().default(8)
    .description('单条消息最多自动 OCR 几张图片，超出的替换为占位文字（模型能看图时改为原图照发）。'),
  autoOcrMaxChars: Schema.number().default(12000)
    .description('每张图片自动 OCR 后最多注入多少字符。'),
  autoOcrDenseChars: Schema.number().default(300)
    .description('auto 模式判定「文字很密」的最小字符数（去掉空白后统计）。一页题目通常 1000+，普通界面截图常在 200 以内。'),
  autoOcrDenseLines: Schema.number().default(10)
    .description('auto 模式判定「文字很密」的最小行数。字符数和行数同时达标才算密——宁可把图发给模型，也不要把一张该看的截图换成文字。'),
  autoOcrDetectCode: Schema.boolean().default(true)
    .description('auto 模式把代码截图当普通截图（原图直发）：行号、缩进、括号在 OCR 文本里会坏掉，看图比读被拆坏的代码更准。关掉则和别的密文字图一样转成文字。'),
  autoOcrDetectFigures: Schema.boolean().default(true)
    .description('auto 模式把「带图形的整页题」当普通截图（原图直发）：几何图、图表、表格在 OCR 文字里会整块消失。关掉则只要文字够密就转文字。'),
  autoOcrJudgeMaxTokens: Schema.number().default(800)
    .description('decide 模式：判定调用最多生成多少 token（含思考）。判定只需要一个很短的 JSON。'),
  autoOcrJudgeEffort: Schema.string().default('')
    .description('decide 模式：判定调用的 reasoning effort（如 low / high / max）。留空时按该模型声明的档位自动选最低的一档。'),
  autoOcrJudgeTimeoutMs: Schema.number().default(45000)
    .description('decide 模式：单张图片的判定超时（毫秒）。超时或调用失败都会回落 auto 规则，不挡用户消息。'),
  warmup: Schema.boolean().default(false)
    .description('插件加载后先把 OCR worker 拉起来（约 2 秒，常驻到空闲超时），第一张图不用再等模型加载。没开就是第一次用时才启动。'),
})

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const WORKER_PATH = path.join(PLUGIN_DIR, 'worker.mjs')
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).version ?? ''
  } catch {
    return ''
  }
})()
// 引擎只解 PNG/JPEG；这两个以外的图片格式逐条给可执行的提示，而不是抛引擎原文。
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg'])
const UNSUPPORTED_IMAGE_EXTS = new Map([
  ['.bmp', 'BMP'],
  ['.tif', 'TIFF'],
  ['.tiff', 'TIFF'],
  ['.webp', 'WebP'],
  ['.gif', 'GIF'],
  ['.heic', 'HEIC'],
  ['.avif', 'AVIF'],
  ['.ico', 'ICO'],
])
const CONVERT_TO_PNG_HINT = 'OCR 引擎只解 PNG/JPEG；用系统「画图」或截图工具另存为 PNG 再试。'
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
    this.version = null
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
      this.version = message.version
      this.readyResolve?.({ version: message.version, pdf: message.pdf })
      this.readyResolve = null
      this.readyReject = null
      // 就绪后不再「启动中」：state() 靠这个字段区分 starting / ready。
      this.ready = null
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

// 引擎对非 PNG/JPEG 只会回一句 "Input is not a supported JPEG or PNG image"，
// 对用户没有可操作性；换成「这是什么格式、该怎么办」。
export function explainOcrError(error, filePath = '') {
  const message = String(error?.message ?? error)
  if (/not a supported JPEG or PNG/iu.test(message)) {
    const ext = filePath === '' ? '' : path.extname(String(filePath)).toLowerCase()
    const label = ext === '' ? '这张图' : (UNSUPPORTED_IMAGE_EXTS.get(ext) ?? `${ext} 图`)
    return `${label}不是 PNG/JPEG，OCR 引擎解不了。${CONVERT_TO_PNG_HINT}`
  }
  return message
}

// ---------------------------------------------------------------- auto OCR
// 粘贴/附加的图片在进入模型请求前换成 OCR 文字。做两件事：
//   1) 包装 llm.resolveModelInfo，给声明的 inputModalities 补上 image，
//      否则纯文本模型在「按下发送」时就会被准入拦掉，图片根本进不来；
//   2) 在 agent/pre-step 里把 image 内容块改写成 text 块。
// 图片按 attachmentId 缓存，历史消息每轮重新投影时不会重复识别。

// autoOcrMode / modelAcceptsImages / createModalityTracker / isDenseDocument 是
// 自动 OCR 的判定核心，不依赖宿主，导出给 test 直接跑。
export function autoOcrMode(settings) {
  if (settings.autoOcr === 'off') return 'off'
  if (settings.autoOcr === 'smart') return 'smart'
  if (settings.autoOcr === 'auto') return 'auto'
  if (settings.autoOcr === 'decide') return 'decide'
  return 'always'
}

const MODALITY_CACHE_LIMIT = 128

// 模型自己能不能看图：只有明确声明了 image 才算能。声明缺失（info 里没有
// inputModalities）按纯文本处理——宁可多转一次文字，也不要把图片发给一个
// 可能直接报错的端点。
export function modelAcceptsImages(info) {
  return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
}

// 文字量：字符数按去空白统计，行数优先用引擎给的（引擎按行合并，比 text 里的
// 换行更准）。判定和诊断都走这一个函数，两处数字才不会对不上。
export function measureDocument(text, lineCount) {
  const body = String(text ?? '')
  return {
    characters: body.replace(/\s+/gu, '').length,
    lines: Number.isFinite(lineCount)
      ? lineCount
      : body.split('\n').filter((line) => line.trim() !== '').length,
  }
}

// 一张代码截图值不值得换成文字？不值得：行号会混进正文，`{`、`;`、缩进这类
// 结构信息 OCR 常常丢，模型读一段被拆坏的代码比直接看图更差。判据是「有多少行
// 长得像代码」，不按语言，也不看中文占比（英文试卷同样要被识别）。
const CODE_LINE = /(^|\s)(import|export|const|let|var|function|return|class|def|if|elif|else|for|while|public|private|static|async|await|try|catch)\b|[;{}]\s*$|=>|console\.|require\(/u

export function looksLikeCode(text, { ratio = 0.3 } = {}) {
  const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) return false
  const hits = lines.filter((line) => CODE_LINE.test(line)).length
  return hits / lines.length >= Math.max(0.05, ratio)
}

// 这张图是不是「一整页文字」（题目、合同、扫描件）：要把图和文字一起看，字符和
// 行数都得够。只满足一条不算——一张长条聊天截图行数很多但字数少，把它换成文字
// 反而丢掉了你想看的东西。
export function isDenseDocument(text, lineCount, { chars = 300, lines = 10 } = {}) {
  const measured = measureDocument(text, lineCount)
  return measured.characters >= Math.max(1, chars) && measured.lines >= Math.max(1, lines)
}

export const JUDGE_ROUTES = ['ocr', 'vision', 'both']

export const JUDGE_SYSTEM_PROMPT = [
  '你是图片输入路由判定器。你要判断主模型为了完成用户的事，应该怎样使用这张图片和它的本地 OCR 结果。',
  '只能输出一个 JSON 对象，格式：{"route":"ocr|vision|both","reason":"不超过 30 个字"}。不要输出别的文字。',
  'route 的含义：',
  '- "vision"：原图的版式、位置、图形、颜色、界面、聊天或代码结构本身是必要信息，OCR 文字会把它丢掉。代码截图、UI/聊天截图、照片、图表/几何图/示意图、手写体通常选它。',
  '- "ocr"：图片就是一页或一段纯文字，文字本身是全部信息，OCR 干净且置信度高，没有需要看原图的图形或版式。题干、合同、扫描文档、纯文字截图通常选它。',
  '- "both"：既要 OCR 的逐字文本，又要原图的版面/图形/图表来核对或理解；或者 OCR 置信度偏低、页面带图形/表格但文字仍很有用。整页带图题、图文混排、复杂表格通常选它。',
  '看不清或拿不准时不要猜；优先选能保证准确性的方式，但不要一上来就给两种输入。',
].join('\n')

/**
 * 判定模型要求的 JSON 只有 route 一个关键字段。模型偶尔会包一层 ```json
 * 或前后多说一句话，这里只接受能解析出的 route，接受不了就返回 null 交给兜底。
 */
export function parseRouteDecision(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw === '') return null
  const candidates = [raw]
  const object = raw.match(/\{[\s\S]*\}/u)
  if (object) candidates.push(object[0])
  for (const candidate of candidates) {
    let parsed
    try {
      parsed = JSON.parse(candidate.replace(/^```(?:json)?\s*|\s*```$/giu, '').trim())
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const route = typeof parsed.route === 'string' ? parsed.route.trim().toLowerCase() : ''
    if (!JUDGE_ROUTES.includes(route)) continue
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().replace(/\s+/gu, ' ').slice(0, 120) : ''
    return { route, reason }
  }
  return null
}

export function chooseJudgeEffort(info, override) {
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const efforts = Array.isArray(info?.reasoning?.efforts)
    ? info.reasoning.efforts
        .map((entry) => typeof entry === 'string' ? entry : entry?.id)
        .filter((id) => typeof id === 'string' && id !== '')
    : []
  for (const preferred of ['low', 'minimal', 'none', 'off', 'medium', 'high', 'max']) {
    if (efforts.includes(preferred)) return preferred
  }
  return undefined
}

export function buildJudgePrompt(measured, { excerptChars = 1200 } = {}) {
  const text = String(measured?.text ?? '')
  const stats = measureDocument(text, measured?.lineCount)
  const confidence = Number.isFinite(measured?.meanConfidence)
    ? measured.meanConfidence.toFixed(3)
    : '未知'
  const coverage = Number.isFinite(measured?.coverage)
    ? `${(measured.coverage * 100).toFixed(1)}%`
    : '未知'
  const hole = Number.isFinite(measured?.holeRatio)
    ? `${Math.round(measured.holeRatio * 100)}%`
    : '未知'
  const averageLine = stats.lines > 0 ? (stats.characters / stats.lines).toFixed(1) : '0'
  const excerpt = text.trim().slice(0, Math.max(0, excerptChars))
  const lines = [
    '本地 OCR 统计（仅用于辅助判定，不是用户问题）：',
    `- 去空白字符数：${stats.characters}`,
    `- OCR 行数：${stats.lines}`,
    `- 行均长：${averageLine}`,
    `- 平均置信度：${confidence}`,
    `- 文字框覆盖面积：${coverage}`,
    `- 文字框内部空白占比：${hole}`,
    `- 看起来像代码：${looksLikeCode(text) ? '是' : '否'}`,
  ]
  if (excerpt !== '') {
    const truncated = text.trim().length > excerptChars ? '（已截断）' : ''
    lines.push(`- OCR 文本片段${truncated}：\n<<<\n${excerpt}\n>>>`)
  }
  lines.push('请结合上面的原图和统计，只输出 JSON。')
  return lines.join('\n')
}

/**
 * 用一个 LLM 判定单张图片的送法。llm/stream 是宿主服务；这里只负责组装
 * 请求、限时和解析。任何异常都抛给运行时，由它回落 auto 启发式。
 */
export function createLlmJudge({ getLlm, getModelInfo, settings = {}, logger } = {}) {
  const infoCache = new Map()
  async function modelInfo(provider, model, signal) {
    if (typeof getModelInfo !== 'function') return undefined
    const key = `${provider}\u0000${model}`
    if (infoCache.has(key)) return infoCache.get(key)
    const pending = Promise.resolve().then(() => getModelInfo(provider, model, signal))
    infoCache.set(key, pending)
    try {
      const value = await pending
      // 没取到信息不等于「这个模型没有 effort 档位」：不缓存，下次再问一次。
      if (value === undefined || value === null) infoCache.delete(key)
      return value
    } catch (error) {
      infoCache.delete(key)
      logger?.debug?.(`dsh-ocr-light: 判定模型信息解析失败：${error?.message ?? error}`)
      return undefined
    }
  }
  return async function judgeRoute({ selection, block, measured, signal, sessionId } = {}) {
    const provider = selection?.provider
    const model = selection?.model
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
      throw new Error('判定模型未选择')
    }
    const llm = getLlm?.()
    if (!llm || typeof llm.stream !== 'function') throw new Error('llm.stream 不可用')
    const maxTokens = Math.max(64, Math.min(4096, Number(settings.autoOcrJudgeMaxTokens) || 800))
    const timeoutMs = Math.max(1000, Math.min(600000, Number(settings.autoOcrJudgeTimeoutMs) || 45000))
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const callSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const startedAt = Date.now()
    let deltas = ''
    const blocks = []
    try {
      // 模型信息解析也算进同一次判定的超时预算，避免适配器查询拖过 timeout。
      const info = await modelInfo(provider, model, callSignal)
      callSignal.throwIfAborted()
      const effort = chooseJudgeEffort(info, settings.autoOcrJudgeEffort)
      for await (const chunk of llm.stream({
        provider,
        model,
        system: JUDGE_SYSTEM_PROMPT,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', attachment: block.attachment },
            { type: 'text', text: buildJudgePrompt(measured) },
          ],
        }],
        maxTokens,
        ...effort === undefined ? {} : { reasoningEffort: effort },
        ...sessionId === undefined ? {} : { sessionId },
        signal: callSignal,
      })) {
        callSignal.throwIfAborted()
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          deltas += chunk.text
        } else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
          blocks.push(chunk.block.text)
        } else if (chunk?.type === 'finish') {
          const kind = chunk.reason?.kind
          if (kind === 'error') throw new Error(chunk.reason?.failure?.message ?? '判定调用失败')
          if (kind === 'aborted') {
            const failure = chunk.reason?.failure
            const error = new Error(failure?.message ?? '判定调用被中断')
            error.name = 'AbortError'
            throw error
          }
        }
      }
      const raw = (deltas.trim() === '' ? blocks.join('') : deltas).trim()
      const route = parseRouteDecision(raw)
      if (!route) {
        const sample = raw === '' ? '（空回复）' : raw.replace(/\s+/gu, ' ').slice(0, 200)
        throw new Error(`判定模型没有返回可解析的 route：${sample}`)
      }
      return {
        ...route,
        judgeProvider: provider,
        judgeModel: model,
        judgeEffort: effort,
        judgeElapsedMs: Date.now() - startedAt,
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (timeoutSignal.aborted) throw new Error(`判定超时（${timeoutMs}ms）`)
      throw error
    }
  }
}

// 记录「哪个模型自己能看图」。提交图片时的准入检查一定会为当前模型调用一次
// llm.resolveModelInfo，所以到 pre-step 时通常已有答案，不必再问适配器；没记录
// 过的模型（冷启动、子代理、刚切换的路由）由调用方补一次解析。
export function createModalityTracker(limit = MODALITY_CACHE_LIMIT) {
  const cache = new Map()
  const keyOf = (provider, model) => `${provider}\u0000${model}`
  return {
    record(provider, model, info) {
      if (typeof provider !== 'string' || typeof model !== 'string') return
      const key = keyOf(provider, model)
      cache.delete(key)
      cache.set(key, modelAcceptsImages(info))
      while (cache.size > Math.max(1, limit)) cache.delete(cache.keys().next().value)
    },
    /** true/false = 已知这个模型能不能看图；null = 还没解析过这个模型。 */
    nativeImage(selection) {
      if (selection === null || typeof selection !== 'object') return null
      const { provider, model } = selection
      if (typeof provider !== 'string' || typeof model !== 'string') return null
      const hit = cache.get(keyOf(provider, model))
      return hit === undefined ? null : hit
    },
    /** ocr_status 用：目前已经知道看图能力的路由，最近的排在后面。 */
    entries() {
      const out = []
      for (const [key, acceptsImages] of cache) {
        const [provider, model] = key.split('\u0000')
        out.push({ provider, model, acceptsImages })
      }
      return out
    },
  }
}

function attachmentCacheKey(ref) {
  if (ref === null || typeof ref !== 'object') return JSON.stringify(ref)
  return ref.attachmentId ?? ref.id ?? ref.digest ?? JSON.stringify(ref)
}

// 平均置信度低于这个值时，文字块会注明「可能不准」——模型对数字和公式会更谨慎。
const LOW_CONFIDENCE = 0.85

// 文字包围盒内部的空白格子占比。实测：纯文字题页 0.28~0.31，带几何图/图表/
// 表格的题页 0.61~0.67，中间留 0.45 当分界，两侧都有 0.14 以上余量。
const FIGURE_HOLE_RATIO = 0.45

// 判定失败时按启发式兜底，兜底结果也缓存，避免历史图片每一轮都重试判定；
// 但只留 5 分钟，判定服务恢复后同一张图再次出现还能重试。
const FALLBACK_VERDICT_TTL_MS = 5 * 60 * 1000

function formatAutoOcrText(index, text, { lowConfidence = false, withImage = false } = {}) {
  const body = String(text ?? '').trim()
  const hint = lowConfidence ? '；平均识别置信度偏低，数字/公式可能有误' : ''
  if (body === '') {
    return `[图片 ${index}：本地 OCR 未识别到文字${hint}${withImage ? '；同条消息附原图' : ''}]`
  }
  const source = withImage
    ? '本地 PP-OCRv6；同条消息附原图，版面/图形以原图为准'
    : '本地 PP-OCRv6，未发送原图'
  return `[图片 ${index} 的 OCR 文字（${source}${hint}）]\n${body}\n[/图片 ${index}]`
}

// 记录 auto 模式最近几次判定，ocr_status 打出来，方便判断阈值该往哪边调。
export function createDecisionLog(limit = 8) {
  const entries = []
  return {
    push(entry) {
      entries.push(entry)
      while (entries.length > Math.max(1, limit)) entries.shift()
    },
    entries() {
      return [...entries]
    },
  }
}

export function createAutoOcrRuntime({ worker, attachments, settings, logger, decisions = null, judge = null }) {
  const cache = new Map()
  const cacheLimit = 200
  const verdicts = new Map()
  const verdictLimit = 200

  function remember(key, value) {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value)
  }

  function rememberVerdict(key, value, ttlMs = 0) {
    if (verdicts.has(key)) verdicts.delete(key)
    verdicts.set(key, ttlMs > 0 ? { ...value, expiresAt: Date.now() + ttlMs } : value)
    while (verdicts.size > verdictLimit) verdicts.delete(verdicts.keys().next().value)
  }

  function recallVerdict(key) {
    if (!verdicts.has(key)) return undefined
    const value = verdicts.get(key)
    if (Number.isFinite(value?.expiresAt) && Date.now() >= value.expiresAt) {
      verdicts.delete(key)
      return undefined
    }
    verdicts.delete(key)
    verdicts.set(key, value)
    return value
  }

  // 返回 { text, lineCount }：auto 模式要先看文字量，再决定要不要替换。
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
      const value = {
        text,
        lineCount: Number.isFinite(result?.lineCount) ? Number(result.lineCount) : undefined,
        characters: Number.isFinite(result?.characters) ? Number(result.characters) : undefined,
        meanConfidence: Number.isFinite(result?.meanConfidence) ? Number(result.meanConfidence) : undefined,
        coverage: Number.isFinite(result?.coverage) ? Number(result.coverage) : undefined,
        holeRatio: Number.isFinite(result?.holeRatio) ? Number(result.holeRatio) : undefined,
        elapsedMs: Number.isFinite(result?.elapsedMs) ? Number(result.elapsedMs) : undefined,
      }
      remember(key, value)
      return value
    } finally {
      if (tempPath) {
        fs.promises.unlink(tempPath).catch(() => {})
      }
    }
  }

  /**
   * @param policy.visionModel 本次请求的模型自己看得见图（false 时一律换成文字）
   * @param policy.denseOnly   只在文字很密时才换（auto 模式 + 模型能看图）
   * @param policy.judge       模型判定用的 selection（decide 模式 + 模型能看图）
   */
  async function rewriteMessages(messages, signal, policy = {}) {
    const visionModel = policy.visionModel === true
    const denseOnly = visionModel && policy.denseOnly === true
    const judgeSelection = visionModel && policy.judge && typeof judge === 'function' ? policy.judge : null
    const judgeMode = judgeSelection !== null
    // 模型自己看得见图、又不要求判密度或叫模型判：一张图都不用识别，原样交回去。
    if (visionModel && !denseOnly && !judgeMode) return messages
    const maxImages = Math.max(1, Math.min(32, Number(settings.autoOcrMaxImages) || 8))
    const maxChars = Math.max(1000, Math.min(MAX_CHARS_CAP, Number(settings.autoOcrMaxChars) || 12000))
    const thresholds = {
      chars: Math.max(1, Number(settings.autoOcrDenseChars) || 300),
      lines: Math.max(1, Number(settings.autoOcrDenseLines) || 10),
    }
    const rewritten = []
    for (const message of messages) {
      const content = message?.content
      if (!Array.isArray(content) || !content.some((block) => block?.type === 'image')) {
        rewritten.push(message)
        continue
      }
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
          // 模型自己看得见图时，超上限的图原样留着：不 OCR 就没有成本。
          nextContent.push(visionModel
            ? block
            : { type: 'text', text: `[图片 ${index}：超过单条消息自动 OCR 上限（${maxImages} 张），未识别]` })
          continue
        }
        if (!block.attachment) {
          nextContent.push({ type: 'text', text: `[图片 ${index}：附件引用缺失，无法识别]` })
          continue
        }
        let measured
        try {
          measured = await ocrAttachment(block.attachment, signal)
        } catch (error) {
          if (error?.name === 'AbortError') throw error
          const reason = explainOcrError(error)
          // auto / decide 模式下识别失败只是「判断不了」，那就把原图交给模型。
          if (denseOnly || judgeMode) {
            logger?.debug?.(`dsh-ocr-light: 图片 ${index} 预识别失败，按原图发送：${reason}`)
            nextContent.push(block)
            continue
          }
          logger?.warn?.(`dsh-ocr-light: 自动 OCR 图片 ${index} 失败：${reason}`)
          nextContent.push({ type: 'text', text: `[图片 ${index}：本地 OCR 失败（${reason}），原图未发送]` })
          continue
        }
        const denseText = isDenseDocument(measured.text, measured.lineCount, thresholds)
        const stats = measureDocument(measured.text, measured.lineCount)
        const useHeuristics = denseOnly || judgeMode
        // 代码截图即使字很多也留原图：被拆坏的代码比一张图更难读。
        const skipForCode = useHeuristics && settings.autoOcrDetectCode !== false && looksLikeCode(measured.text)
        // 整页题目里带着几何图/图表/表格：文字包围盒内部有大片空白，OCR 只会留下题干、
        // 把图丢掉，这种情况也留原图。
        const figureHole = Number.isFinite(measured.holeRatio) && measured.holeRatio >= FIGURE_HOLE_RATIO
        const skipForFigure = useHeuristics && settings.autoOcrDetectFigures !== false && figureHole
        const limited = truncate(measured.text, maxChars)
        const lowConfidence = Number.isFinite(measured.meanConfidence) && measured.meanConfidence < LOW_CONFIDENCE

        if (judgeMode) {
          const fallbackRoute = denseText && !skipForCode && !skipForFigure ? 'ocr' : 'vision'
          const fallbackReason = skipForCode ? '代码截图' : skipForFigure ? '页面含图形/表格' : denseText ? '判定失败，按密文字兜底' : '判定失败，按启发式兜底'
          const cacheKey = `${attachmentCacheKey(block.attachment)}\u0000${judgeSelection.provider}\u0000${judgeSelection.model}`
          let verdict = recallVerdict(cacheKey)
          let source = 'cache'
          if (!verdict) {
            try {
              const judged = await judge({ selection: judgeSelection, block, measured, signal, sessionId: policy.sessionId })
              if (!JUDGE_ROUTES.includes(judged?.route)) throw new Error('判定模型返回的 route 无效')
              verdict = {
                route: judged.route,
                reason: judged.reason ?? '',
                judgeProvider: judged.judgeProvider ?? judgeSelection.provider,
                judgeModel: judged.judgeModel ?? judgeSelection.model,
                judgeEffort: judged.judgeEffort,
                judgeElapsedMs: judged.judgeElapsedMs,
              }
              rememberVerdict(cacheKey, verdict)
              source = 'judge'
            } catch (error) {
              if (signal?.aborted) throw error
              const reason = error?.message ?? String(error)
              logger?.warn?.(`dsh-ocr-light: 图片 ${index} 判定失败，按启发式兜底：${reason}`)
              verdict = {
                route: fallbackRoute,
                reason: fallbackReason,
                judgeProvider: judgeSelection.provider,
                judgeModel: judgeSelection.model,
                judgeError: reason,
              }
              rememberVerdict(cacheKey, verdict, FALLBACK_VERDICT_TTL_MS)
              source = 'fallback'
            }
          }
          decisions?.push({
            index,
            characters: stats.characters,
            lines: stats.lines,
            confidence: measured.meanConfidence,
            coverage: measured.coverage,
            holeRatio: measured.holeRatio,
            elapsedMs: measured.elapsedMs,
            route: verdict.route,
            routeSource: source,
            reason: verdict.reason,
            judge: `${verdict.judgeProvider}/${verdict.judgeModel}`,
            judgeElapsedMs: source === 'judge' ? verdict.judgeElapsedMs : undefined,
            judgeError: source === 'fallback' ? verdict.judgeError : undefined,
          })
          if (verdict.route === 'vision') {
            nextContent.push(block)
            continue
          }
          if (verdict.route === 'both') {
            nextContent.push({ type: 'text', text: formatAutoOcrText(index, limited.text, { lowConfidence, withImage: true }) })
            nextContent.push(block)
            continue
          }
          nextContent.push({ type: 'text', text: formatAutoOcrText(index, limited.text, { lowConfidence }) })
          continue
        }

        if (denseOnly) {
          decisions?.push({
            index,
            characters: stats.characters,
            lines: stats.lines,
            confidence: measured.meanConfidence,
            coverage: measured.coverage,
            holeRatio: measured.holeRatio,
            elapsedMs: measured.elapsedMs,
            dense: denseText && !skipForCode && !skipForFigure,
            ...skipForCode ? { reason: '代码截图' } : {},
            ...!skipForCode && skipForFigure ? { reason: '页面含图形/表格' } : {},
          })
        }
        if (denseOnly && (!denseText || skipForCode || skipForFigure)) {
          nextContent.push(block)
          continue
        }
        nextContent.push({ type: 'text', text: formatAutoOcrText(index, limited.text, { lowConfidence }) })
      }
      // 整条消息的图都原样留着：交回原对象，上层就不会以为发生了改写。
      if (nextContent.length === content.length && nextContent.every((block, at) => block === content[at])) {
        rewritten.push(message)
        continue
      }
      rewritten.push({ ...message, content: nextContent })
    }
    // 一张图都没换（模型能看图、图又不够密）时交回原数组，上层据此判断「无需改写」。
    if (rewritten.length === messages.length && rewritten.every((message, at) => message === messages[at])) {
      return messages
    }
    return rewritten
  }

  return { rewriteMessages }
}

function installAutoOcr(ctx, settings, worker, logger, modalities, decisions) {
  const mode = autoOcrMode(settings)
  if (mode === 'off') return

  // 这个记录由 apply 持有，ocr_status 也读得到，用来回答「为什么这张图还是被转成了文字」。
  // 判定「这个模型自己能不能看图」必须用没被下面改写的原函数问，否则问到的永远是
  // 补过 image 的结果。
  let resolveModelInfo
  let llmService = null

  // 1) 准入桥：让声明为纯文本的模型也能收到图片消息（之后会被下面的钩子换成文字）。
  ctx.inject(['llm'], (llmCtx) => {
    const llm = llmCtx.llm ?? llmCtx.get?.('llm')
    llmService = llm ?? null
    if (!llm || typeof llm.resolveModelInfo !== 'function') {
      logger?.warn?.('dsh-ocr-light: llm.resolveModelInfo 不可用，自动 OCR 可能无法收到纯文本模型的图片')
      return
    }
    const original = llm.resolveModelInfo
    resolveModelInfo = (provider, model, signal) => original.call(llm, provider, model, signal)
    const bridged = async function bridgedResolveModelInfo(provider, model, signal) {
      const info = await original.call(llm, provider, model, signal)
      if (!info || typeof info !== 'object') return info
      // 先按原样记一笔：这条记录回答的是「模型本身能不能看图」。
      modalities.record(provider, model, info)
      const declared = Array.isArray(info.inputModalities) ? [...info.inputModalities] : []
      if (!declared.includes('image')) declared.push('image')
      return { ...info, inputModalities: declared }
    }
    llm.resolveModelInfo = bridged
    if (typeof llmCtx.effect === 'function') {
      llmCtx.effect(() => () => {
        if (llm.resolveModelInfo === bridged) llm.resolveModelInfo = original
      })
    }
  })

  // 2) 请求前改写：image 块 -> OCR 文字块。always 全换；smart / auto 先看模型自己
  //    能不能看图（auto 再看图片内容密不密）。
  ctx.inject(['attachments'], (attachmentCtx) => {
    const attachments = attachmentCtx.attachments ?? attachmentCtx.get?.('attachments')
    if (!attachments) {
      logger?.warn?.('dsh-ocr-light: 附件服务不可用，粘贴图片自动 OCR 未启用')
      return
    }

    // 这个模型自己看得见图吗？true 表示可以原图直发、不必为了「能发出去」而 OCR。
    async function modelSeesImages(selection, signal) {
      const known = modalities.nativeImage(selection)
      if (known !== null) return known
      if (typeof resolveModelInfo !== 'function') return false
      try {
        const info = await resolveModelInfo(selection.provider, selection.model, signal)
        modalities.record(selection.provider, selection.model, info)
      } catch (error) {
        logger?.debug?.(`dsh-ocr-light: 无法确认模型 ${selection.provider}/${selection.model} 是否支持图片：${error?.message ?? error}`)
        return false
      }
      return modalities.nativeImage(selection) === true
    }

    const judge = createLlmJudge({
      getLlm: () => llmService,
      getModelInfo: (provider, model, signal) => typeof resolveModelInfo === 'function'
        ? resolveModelInfo(provider, model, signal)
        : Promise.resolve(undefined),
      settings,
      logger,
    })
    const runtime = createAutoOcrRuntime({ worker, attachments, settings, logger, decisions, judge })
    attachmentCtx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!decision || decision.kind !== 'enter') return decision
      const messages = decision.messages
      if (!Array.isArray(messages)) return decision
      const signal = payload?.signal
      // 只有 smart / auto / decide 才需要问模型：always 一律换文字，off 根本没装这个钩子。
      const visionModel = mode === 'always'
        ? false
        : await modelSeesImages(payload?.modelSelection, signal)
      if (mode === 'smart' && visionModel) return decision
      signal?.throwIfAborted()
      const selection = payload?.modelSelection
      const judgeSelection = mode === 'decide' && visionModel
        && typeof selection?.provider === 'string' && typeof selection?.model === 'string'
        ? selection
        : null
      const rewritten = await runtime.rewriteMessages(messages, signal, {
        visionModel,
        denseOnly: mode === 'auto',
        judge: judgeSelection,
        sessionId: payload?.agent?.id,
      })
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
    autoOcrDenseChars: 300,
    autoOcrDenseLines: 10,
    autoOcrDetectCode: true,
    autoOcrDetectFigures: true,
    autoOcrJudgeMaxTokens: 800,
    autoOcrJudgeEffort: '',
    autoOcrJudgeTimeoutMs: 45000,
    warmup: false,
    ...config,
  }
  const worker = new OcrWorker(settings, logger)
  const modalities = createModalityTracker()
  const decisions = createDecisionLog()

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => worker.dispose())
  }

  // 需要就先把 worker 拉起来：模型加载约 2 秒，放在后台不挡启动。
  if (settings.warmup) {
    void Promise.resolve()
      .then(() => worker.start())
      .catch((error) => {
        logger?.debug?.(`dsh-ocr-light: 预热 worker 失败（不影响按需识别）：${error?.message ?? error}`)
      })
  }

  installAutoOcr(ctx, settings, worker, logger, modalities, decisions)

  ctx.tools.register(defineTool({
    name: 'ocr_image',
    description: '用本机离线的 PP-OCRv6 引擎识别图片里的文字（截图、照片、票据、报错框）。不联网、不消耗额度、不走视觉模型；比让模型看图更快更省。只支持 PNG/JPEG（BMP/TIFF/WebP/GIF 请先另存为 PNG）。需要 PDF 请用 ocr_pdf。',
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
          characters: { type: 'integer' },
          meanConfidence: { type: 'number' },
          coverage: { type: 'number' },
          holeRatio: { type: 'number' },
          engine: { type: 'string' },
          elapsedMs: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text.trim() === '' ? '(这张图里没有识别到文字)' : value.text }],
    },
    async execute(args, exec) {
      const { absolute, size } = resolveInputPath(args.path)
      const ext = path.extname(absolute).toLowerCase()
      if (PDF_EXTS.has(ext)) {
        throw new Error('这是 PDF，请改用 ocr_pdf')
      }
      if (UNSUPPORTED_IMAGE_EXTS.has(ext)) {
        throw new Error(`${UNSUPPORTED_IMAGE_EXTS.get(ext)} 格式不支持。${CONVERT_TO_PNG_HINT}`)
      }
      if (!IMAGE_EXTS.has(ext)) {
        throw new Error(`不支持的图片格式：${ext || '(无扩展名)'}；支持 ${[...IMAGE_EXTS].join(' ')}`)
      }
      if (size > 100 * 1024 * 1024) throw new Error('图片超过 100 MB')
      let result
      try {
        result = await worker.request(
          { op: 'image', path: absolute, maxChars: settings.maxChars },
          exec?.signal,
        )
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        throw new Error(explainOcrError(error, absolute))
      }
      const limited = truncate(result.text ?? '', args.maxChars ?? settings.maxChars)
      return {
        text: limited.text,
        lineCount: result.lineCount ?? 0,
        characters: result.characters ?? limited.text.replace(/\s+/gu, '').length,
        ...Number.isFinite(result.meanConfidence) ? { meanConfidence: Number(result.meanConfidence) } : {},
        ...Number.isFinite(result.coverage) ? { coverage: Number(result.coverage) } : {},
        ...Number.isFinite(result.holeRatio) ? { holeRatio: Number(result.holeRatio) } : {},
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
      const mode = autoOcrMode(settings)
      const limits = `单条最多 ${settings.autoOcrMaxImages} 张 / 每张 ${settings.autoOcrMaxChars} 字符`
      const dense = `文字 ≥${settings.autoOcrDenseChars} 字符且 ≥${settings.autoOcrDenseLines} 行`
      const known = modalities.entries()
      const seen = known.slice(-6).map(entry => `${entry.provider}/${entry.model}：${entry.acceptsImages ? '能看图' : '纯文本'}`)
      const describeMode = () => {
        if (mode === 'off') return '关闭（原图按原样发给模型）'
        if (mode === 'always') return `开启（所有图都换文字；${limits}）`
        if (mode === 'smart') return `按模型（能看图的模型原图直发，纯文本模型才换文字；${limits}）`
        if (mode === 'decide') return `模型判定（能看图的模型逐图问当前会话模型：原图 / OCR 文字 / 两者都给；判定失败回落 auto 规则；纯文本模型一律换文字；${limits}）`
        const exceptions = [
          settings.autoOcrDetectCode === false ? null : '代码截图',
          settings.autoOcrDetectFigures === false ? null : '带图形的页',
        ].filter(Boolean)
        return `按内容（能看图的模型：${dense} 才换文字${exceptions.length === 0 ? '' : `，${exceptions.join(' / ')}除外`}，其他原图直发；纯文本模型一律换文字；${limits}）`
      }
      const recent = decisions.entries().slice(-5).map(entry => {
        const confidence = Number.isFinite(entry.confidence) ? `　置信 ${entry.confidence.toFixed(2)}` : ''
        const hole = Number.isFinite(entry.holeRatio) ? `　空白 ${Math.round(entry.holeRatio * 100)}%` : ''
        const took = Number.isFinite(entry.elapsedMs) ? `　${(entry.elapsedMs / 1000).toFixed(1)}s` : ''
        if (typeof entry.route === 'string') {
          const target = entry.route === 'ocr'
            ? '换文字'
            : entry.route === 'vision' ? '原图' : '原图 + OCR 文字'
          const source = entry.routeSource === 'cache'
            ? '缓存'
            : entry.routeSource === 'fallback' ? '兜底' : '模型判定'
          const reason = entry.reason ? `，${entry.reason}` : ''
          const judge = typeof entry.judge === 'string' && entry.judge !== 'undefined/undefined'
            ? `；${entry.judge}`
            : ''
          const judgeMs = Number.isFinite(entry.judgeElapsedMs)
            ? ` ${(entry.judgeElapsedMs / 1000).toFixed(1)}s`
            : ''
          const failure = entry.judgeError ? `；失败：${String(entry.judgeError).slice(0, 160)}` : ''
          return `图片 ${entry.index}：${entry.characters} 字 / ${entry.lines} 行${confidence}${hole}${took} → ${target}（${source}${reason}${failure}${judge}${judgeMs}）`
        }
        const verdict = entry.dense ? '换文字' : `原图（${entry.reason ?? '文字不够密'}）`
        return `图片 ${entry.index}：${entry.characters} 字 / ${entry.lines} 行${confidence}${hole}${took} → ${verdict}`
      })
      const lines = [
        '本地 OCR：light-ocr（PP-OCRv6 Small，ONNX Runtime，离线）',
        `插件版本：${PLUGIN_VERSION || '未知'}${worker.version ? `　引擎：light-ocr ${worker.version}` : ''}`,
        `worker 状态：${worker.state()}`,
        `Node：${node}`,
        `provider：${settings.provider}　PDF DPI：${settings.dpi}　超时：${settings.timeoutMs}ms`,
        `粘贴图自动 OCR：${describeMode()}`,
        ...mode === 'decide' ? [`判定：当前会话模型；effort=${settings.autoOcrJudgeEffort || '自动最低档'}　maxTokens=${settings.autoOcrJudgeMaxTokens}　超时=${settings.autoOcrJudgeTimeoutMs}ms；失败回落 auto 规则`] : [],
        ...mode === 'always' ? [] : [`已知模型能力：${seen.length === 0 ? '还没有记录（发一次图或用一次模型后会写入）' : seen.join('；')}`],
        ...mode !== 'auto' && mode !== 'decide' ? [] : [`最近判定：${recent.length === 0 ? '还没有（发一张图后会写入）' : recent.join('；')}`],
        `上限：单次 ${settings.maxChars} 字符 / ${settings.maxPages} 页`,
        `worker 脚本：${WORKER_PATH}`,
      ]
      return { text: lines.join('\n') }
    },
  }))
}
