/**
 * End-to-end guard: mount the plugin the way the host does, in a separate
 * plain Node process, through a real fake Cordis context, and then call every
 * tool it registered.
 *
 * Why a child process: `apply()` spawns the OCR engine as a grandchild of
 * whoever imports it, and this plugin exists precisely because that engine's
 * native addon can take its process down. Running the mount in a child means a
 * native crash costs the child, not the test runner — and the module under
 * test stays the real one (no patched `spawn`, no second copy of the code).
 *
 * The child only observes and reports JSON; every assertion lives here, so a
 * failure names the behaviour instead of the harness.
 *
 * Tools covered here that the other two files do not touch at all:
 *   ocr_pdf  — page-range parsing, wrong-file-type rejection, real result shape
 *   ocr_status — the status block a user is told to run when OCR misbehaves
 *   apply()  — registration, `inject` wiring, the modality bridge, disposal
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const entryUrl = pathToFileURL(join(root, 'index.js')).href
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const MARKER = '__DSH_OCR_E2E_REPORT__'
const SANDBOX_TIMEOUT_MS = 100_000

// The runner goes on disk for the duration of the run: the child is a few
// hundred lines, which is more than a Windows command line will carry.
const runnerDir = mkdtempSync(join(tmpdir(), 'dsh-ocr-e2e-runner-'))
const runnerPath = join(runnerDir, 'sandbox.mjs')
writeFileSync(runnerPath, `await (${sandbox.toString()})()\n`, 'utf8')

after(() => {
  rmSync(runnerDir, { recursive: true, force: true })
})

let reportPromise = null

/** Run the sandbox once; every test awaits this same report. */
function sandboxReport() {
  if (reportPromise !== null) return reportPromise
  reportPromise = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runnerPath], {
      cwd: root,
      env: { ...process.env, DSH_OCR_E2E_ENTRY: entryUrl, DSH_OCR_E2E_DIR: root },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(reject, new Error(`沙箱 ${SANDBOX_TIMEOUT_MS}ms 内没有结束（引擎可能卡住），已杀掉子进程`))
    }, SANDBOX_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
    child.on('error', (error) => finish(reject, new Error(`无法启动沙箱子进程：${error.message}`)))
    child.on('close', (code) => {
      const line = stdout.split(/\r?\n/u).filter(candidate => candidate.startsWith(MARKER)).pop()
      if (line === undefined) {
        return finish(reject, new Error(
          `沙箱没有输出报告（exit=${code}）\n--- stdout ---\n${stdout.slice(-3000)}\n--- stderr ---\n${stderr}`,
        ))
      }
      let parsed
      try {
        parsed = JSON.parse(line.slice(MARKER.length))
      } catch (error) {
        return finish(reject, new Error(`沙箱报告不是合法 JSON：${error.message}`))
      }
      if (parsed.mode === 'crash') {
        return finish(reject, new Error(`沙箱在 mount 过程中崩溃：\n${parsed.reason}`))
      }
      finish(resolve, parsed)
    })
  })
  return reportPromise
}

/**
 * A live report, or null when the host peer is not installed here (the child
 * then degrades to the static source check the last test asserts). Same skip
 * contract as package.test.mjs, so CI without a DSH install stays green.
 */
async function liveReport(t) {
  const report = await sandboxReport()
  if (report.mode !== 'live') {
    t.skip(`本机加载不到插件（${report.reason ?? report.mode}），已退化为静态检查`)
    return null
  }
  return report
}

/**
 * The tool's declared output schema is part of its contract with the host:
 * `additionalProperties: false` means an undeclared field is a schema
 * violation at runtime, and a missing required field breaks replay.
 */
function assertDeclaredShape(tool, probe, label) {
  assert.equal(probe.threw, false, `${label} 本应成功，实际抛错：${probe.message}`)
  const keys = probe.keys ?? []
  const declared = new Set(tool.schemaProperties)
  assert.deepEqual(
    keys.filter(key => !declared.has(key)),
    [],
    `${label} 返回了 output schema 没声明的字段（schema 是 additionalProperties: false）`,
  )
  for (const required of tool.schemaRequired) {
    assert.ok(keys.includes(required), `${label} 缺少 schema 声明必有的字段 ${required}`)
  }
}

test('the plugin module declares the Cordis plugin contract', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  assert.equal(report.exported.name, 'ocr-light')
  assert.ok(Array.isArray(report.exported.inject), 'inject 必须是数组')
  assert.ok(report.exported.inject.includes('tools'), '插件必须声明 tools 依赖')
  assert.equal(report.exported.config, 'function', 'Config 必须是 schemastery 校验器')
  assert.equal(report.exported.apply, 'function', 'apply 必须导出')
  assert.equal(report.exported.explainOcrError, 'function', 'explainOcrError 是对外导出，auto OCR 也用它')
})

test('apply registers exactly the three documented tools', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  assert.deepEqual(Object.keys(report.tools).sort(), ['ocr_image', 'ocr_pdf', 'ocr_status'])

  const image = report.tools.ocr_image
  const pdf = report.tools.ocr_pdf
  const status = report.tools.ocr_status

  assert.deepEqual([...image.requiredParams].sort(), ['path'])
  assert.deepEqual([...pdf.requiredParams].sort(), ['path'])
  assert.deepEqual([...status.requiredParams].sort(), [])

  // 每个工具都得有 execute，否则注册成功、调用时才是错的。
  for (const tool of [image, pdf, status]) {
    assert.equal(tool.hasExecute, true, `${tool.name} 没有 execute`)
    assert.equal(tool.descriptionIsString, true, `${tool.name} 没有描述，模型看不到它做什么`)
  }

  // 可选参数：少了它们，用户就没法按次调 dpi / 截断上限。
  assert.ok(image.paramKeys.includes('maxChars'), 'ocr_image 缺 maxChars')
  for (const key of ['pages', 'dpi', 'maxChars']) {
    assert.ok(pdf.paramKeys.includes(key), `ocr_pdf 缺参数 ${key}`)
  }
  // PDF 的结果结构与图片不同：有 pageCount，没有置信度/版面指标。
  assert.ok(pdf.schemaProperties.includes('pageCount'), 'ocr_pdf 的 output schema 缺 pageCount')
  assert.ok(image.schemaProperties.includes('meanConfidence'), 'ocr_image 的 output schema 缺 meanConfidence')
})

test('every tool renders its result as one text block', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  for (const tool of Object.values(report.tools)) {
    const sample = tool.renderSample
    assert.equal(sample.threw, undefined, `${tool.name} 的 render 抛错：${sample.threw}`)
    assert.equal(sample.isArray, true, `${tool.name} 的 render 必须返回内容块数组`)
    assert.ok(sample.count >= 1, `${tool.name} 的 render 返回了空数组`)
    assert.equal(sample.firstType, 'text', `${tool.name} 的 render 第一块必须是 text`)
    assert.equal(sample.firstTextIsString, true, `${tool.name} 的 render 把 text 变成了非字符串`)
  }
  // 图片类工具在「没识别到字」时不能直接渲染空字符串，否则模型收到一个空块。
  assert.equal(report.tools.ocr_image.renderSample.firstTextNonBlank, true, '空文本时 ocr_image 的渲染应有占位说明')
  assert.equal(report.tools.ocr_pdf.renderSample.firstTextNonBlank, true, '空文本时 ocr_pdf 的渲染应有占位说明')
})

test('ocr_image rejects unusable input with a real Error and names what it looked at', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  const keys = [
    'ocr_image:no-args',
    'ocr_image:blank-path',
    'ocr_image:missing',
    'ocr_image:directory',
    'ocr_image:pdf',
    'ocr_image:bmp',
    'ocr_image:txt',
  ]
  for (const key of keys) {
    const probe = report.probes[key]
    assert.ok(probe, `缺少探针 ${key}`)
    assert.equal(probe.threw, true, `${key} 应当拒绝，实际成功返回`)
    assert.equal(probe.isError, true, `${key} 抛出的不是 Error 实例（会变成未捕获异常）`)
    assert.ok(String(probe.message ?? '').length > 0, `${key} 的错误信息是空的`)
  }

  // 相对路径按进程工作目录解析：存在的文件走到扩展名分支，不存在的才说找不到。
  assert.match(String(report.probes['ocr_image:txt'].message), /png/iu, 'txt 的提示里要说清支持 PNG/JPEG')
  assert.match(String(report.probes['ocr_image:missing'].message), /missing-image\.png/u, '找不到文件时要点出具体路径')
  assert.notEqual(report.probes['ocr_image:txt'].message, report.probes['ocr_image:missing'].message)
  // 走错工具是最常见的一次失败：把 PDF 交给图像工具必须指路到 ocr_pdf。
  assert.match(String(report.probes['ocr_image:pdf'].message), /ocr_pdf/u, 'PDF 交给 ocr_image 时要指路 ocr_pdf')
  assert.match(String(report.probes['ocr_image:bmp'].message), /BMP/u, 'BMP 的提示要点出格式名')
})

test('ocr_pdf rejects bad input and bad page ranges before the engine is touched', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  const keys = [
    'ocr_pdf:no-args',
    'ocr_pdf:blank-path',
    'ocr_pdf:missing',
    'ocr_pdf:not-pdf',
    'ocr_pdf:pages-garbage',
    'ocr_pdf:pages-reversed',
    'ocr_pdf:pages-zero',
  ]
  for (const key of keys) {
    const probe = report.probes[key]
    assert.ok(probe, `缺少探针 ${key}`)
    assert.equal(probe.threw, true, `${key} 应当拒绝，实际成功返回`)
    assert.equal(probe.isError, true, `${key} 抛出的不是 Error 实例（会变成未捕获异常）`)
    assert.ok(String(probe.message ?? '').length > 0, `${key} 的错误信息是空的`)
  }

  // 传错文件类型要指路到另一个工具。
  assert.match(String(report.probes['ocr_pdf:not-pdf'].message), /ocr_image/u, '图片交给 ocr_pdf 时要指路 ocr_image')
  assert.match(String(report.probes['ocr_pdf:missing'].message), /missing-doc\.pdf/u, '找不到文件时要点出具体路径')
  // 页码错误必须回显用户写的那一段，否则不知道三段里哪段错了。
  assert.match(String(report.probes['ocr_pdf:pages-garbage'].message), /abc/u, '页码格式错误要回显原文')
  assert.match(String(report.probes['ocr_pdf:pages-reversed'].message), /3-1/u, '范围颠倒要回显原文')
  assert.match(String(report.probes['ocr_pdf:pages-zero'].message), /0/u, '第 0 页要回显原文')
})

test('no uncaught exception or unhandled rejection escapes the tools', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  // Bad input is the normal case for a file-path tool. Each rejection has to
  // land in the caller's await, not in the process-wide handler: a rejection
  // nobody awaits is invisible here but kills a host that has no handler.
  assert.ok(Array.isArray(report.unhandled), '沙箱没有回报 unhandled 列表，这条断言不能空转')
  assert.deepEqual(report.unhandled, [], '错误输入产生了未捕获异常 / 未处理的 Promise')
})

test('ocr_status reports the engine and config without starting a worker', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  assertDeclaredShape(report.tools.ocr_status, report.statusOff, 'ocr_status')
  const text = report.statusOff.result?.text
  assert.equal(typeof text, 'string')
  assert.ok(text.trim().length > 0, '状态文本是空的')
  assert.ok(text.split(/\r?\n/u).length >= 5, '状态应分多行报告引擎 / worker / 配置，而不是一句话')
  assert.ok(text.includes(manifest.version), `状态里要带插件版本（${manifest.version}），排查首先看这个`)
  assert.ok(text.includes('worker.mjs'), '状态里要给出 worker 脚本路径')

  // 状态块的意义是「我改的配置生效了吗」：用一组不会撞上默认值的数字问它。
  assert.equal(report.statusCustom.threw, false, `自定义配置下 ocr_status 抛错：${report.statusCustom.message}`)
  const custom = report.statusCustom.result?.text
  assert.ok(String(custom).includes('43210'), '状态里没有反映 maxChars 配置')
  assert.ok(String(custom).includes('300'), '状态里没有反映 PDF DPI 配置')

  assert.equal(report.statusAuto.threw, false, `auto 模式下 ocr_status 抛错：${report.statusAuto.message}`)
  assert.notEqual(report.statusAuto.result?.text, text, 'autoOcr 模式变了，状态文本必须跟着变')
})

test('ocr_image mounts the real engine and returns the declared shape', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  if (!report.engine.available) {
    t.skip(`本机没有可用的本地引擎：${report.engine.reason}`)
    return
  }
  const probe = report.probes['ocr_image:success']
  assert.ok(probe, '缺少 ocr_image 的成功探针')
  assertDeclaredShape(report.tools.ocr_image, probe, 'ocr_image')

  const result = probe.result
  assert.equal(typeof result.text, 'string')
  assert.ok(Number.isInteger(result.lineCount) && result.lineCount >= 0, 'lineCount 必须是整数')
  assert.ok(Number.isInteger(result.characters) && result.characters >= 0, 'characters 必须是整数')
  assert.equal(typeof result.engine, 'string')
  assert.ok(result.engine.length > 0, 'engine 必须是引擎名，ocr_status 之外的用户也会看它')
  assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0, 'elapsedMs 必须是整数')
  assert.equal(result.truncated, false)
  // 1×1 空白图：没有文字就该是空字符串，不能是 undefined / null。
  assert.equal(result.text, '')
})

test('ocr_pdf mounts the real engine and returns the declared shape', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  if (!report.engine.available) {
    t.skip(`本机没有可用的本地引擎：${report.engine.reason}`)
    return
  }
  const probe = report.probes['ocr_pdf:success']
  assert.ok(probe, '缺少 ocr_pdf 的成功探针')
  assertDeclaredShape(report.tools.ocr_pdf, probe, 'ocr_pdf')

  const result = probe.result
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0, '两页都带文字的 PDF，text 不该为空')
  assert.equal(result.pageCount, 2, 'pages: "1-2" 应当且仅当返回两页')
  assert.ok(Number.isInteger(result.lineCount) && result.lineCount > 0, 'lineCount 必须是正整数')
  assert.equal(typeof result.engine, 'string')
  assert.ok(result.engine.length > 0)
  assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0)
  assert.equal(result.truncated, false)
})

test('autoOcr: off installs no auto-OCR wiring but still cleans up', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  assert.deepEqual(report.off.injectCalls, [], 'off 模式不该注入 llm / attachments')
  assert.equal(report.off.preStep, 0, 'off 模式不该挂 pre-step 钩子')
  assert.ok(report.off.effectCount >= 1, 'apply 至少要注册一个 disposal effect（worker 要能被关掉）')
  assert.equal(report.offDispose.threw, false, `dispose 抛错：${report.offDispose.messages.join('; ')}`)
})

test('apply() with no config mounts the tools and disposes cleanly', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  assert.equal(report.defaultApply.threw, null, `apply() 无配置时抛错：${report.defaultApply.threw}`)
  assert.equal(report.defaultApply.tools, 3, '无配置时也必须注册三个工具')
  assert.equal(report.defaultApply.preStep, 1, '默认 autoOcr=always 必须挂一个 pre-step 钩子')

  const injected = report.defaultApply.injectCalls.map(deps => [...deps].sort().join('+'))
  assert.deepEqual(injected, ['llm', 'attachments'], '自动 OCR 需要 llm（准入桥）与 attachments（读图）')
  assert.equal(report.defaultApply.dispose.threw, false, `dispose 抛错：${report.defaultApply.dispose.messages.join('; ')}`)
})

test('smart mode widens the modality declaration and restores it on dispose', async (t) => {
  const report = await liveReport(t)
  if (report === null) return
  const smart = report.smart
  assert.deepEqual(smart.injectCalls.map(deps => [...deps].sort().join('+')), ['llm', 'attachments'])

  // 适配器说这个模型只能收 text；桥必须补上 image，否则图片在准入就被拦掉。
  assert.deepEqual(smart.originalModalities, ['text'], '沙箱里的原函数应声明纯文本')
  assert.ok(Array.isArray(smart.bridgedModalities), 'bridged resolveModelInfo 返回值不对')
  assert.ok(smart.bridgedModalities.includes('image'), '纯文本模型的 inputModalities 必须被补上 image')
  assert.ok(smart.bridgedModalities.includes('text'), '原有模态不能被丢掉')
  assert.equal(smart.rescopedAfterApply, true, 'apply 之后 resolveModelInfo 应已换成桥接版')

  assert.equal(smart.dispose.threw, false, `dispose 抛错：${smart.dispose.messages.join('; ')}`)
  assert.equal(smart.restored, true, 'dispose 后必须把宿主的 resolveModelInfo 还原，否则越装越包一层')
})

test('the entry source keeps its exports even when the host peer is absent', async (t) => {
  const report = await sandboxReport()
  if (report.mode === 'live') {
    t.skip('本机宿主 peer 存在，走的是真实 mount 而不是静态检查')
    return
  }
  assert.equal(report.mode, 'static')
  assert.equal(report.sourceChecks.name, true, '源码里没有 export const name')
  assert.equal(report.sourceChecks.inject, true, '源码里没有 export const inject')
  assert.equal(report.sourceChecks.config, true, '源码里没有 export const Config')
  assert.equal(report.sourceChecks.apply, true, '源码里没有 export function apply')
  assert.equal(report.sourceChecks.register, true, '源码里没有 ctx.tools.register(')
  assert.deepEqual([...report.sourceChecks.tools].sort(), ['ocr_image', 'ocr_pdf', 'ocr_status'])
})

// ---------------------------------------------------------------------------
// The sandbox. Nothing below runs in the test process: `sandbox.toString()` is
// written to a temp module and executed as its own Node process. It must stay
// self-contained (dynamic imports only) and must end with `process.exit(0)`, so
// that a worker left alive by a failed assertion cannot hang the run.
// ---------------------------------------------------------------------------
async function sandbox() {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')

  const MARKER = '__DSH_OCR_E2E_REPORT__'
  const ENTRY = process.env.DSH_OCR_E2E_ENTRY
  const PLUGIN_DIR = process.env.DSH_OCR_E2E_DIR

  const report = {
    mode: 'live',
    reason: null,
    platform: process.platform,
    engine: { available: false, reason: '' },
  }

  // A minimal 1x1 transparent PNG: the engine reads it, finds no glyphs, and
  // the tool must still return the documented empty-text shape.
  const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  /**
   * A one-page-per-object PDF with real text, so the PDF lane is exercised
   * without shipping a binary fixture: pdfium renders it, PP-OCRv6 reads it.
   */
  function buildPdf(pageCount) {
    const objects = []
    const pageIds = []
    const contentIds = []
    for (let i = 0; i < pageCount; i += 1) {
      pageIds.push(3 + i * 2)
      contentIds.push(4 + i * 2)
    }
    const fontId = 3 + pageCount * 2
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
    objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`
    for (let i = 0; i < pageCount; i += 1) {
      objects[pageIds[i]] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentIds[i]} 0 R >>`
      const stream = `BT /F1 20 Tf 20 60 Td (Page ${i + 1} OCR 42) Tj ET`
      objects[contentIds[i]] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    }
    objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'

    let pdf = '%PDF-1.4\n'
    const offsets = []
    for (let id = 1; id < objects.length; id += 1) {
      offsets[id] = pdf.length
      pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`
    }
    const xref = pdf.length
    const size = objects.length
    pdf += `xref\n0 ${size}\n0000000000 65535 f \n`
    for (let id = 1; id < objects.length; id += 1) {
      pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
    }
    pdf += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return pdf
  }

  function makeFixtures(dir) {
    const tiny = path.join(dir, 'tiny.png')
    fs.writeFileSync(tiny, Buffer.from(TINY_PNG_BASE64, 'base64'))
    // The BMP / TXT lanes are rejected on the extension before any byte is
    // read, so the contents only have to exist.
    const bmp = path.join(dir, 'image.bmp')
    fs.writeFileSync(bmp, Buffer.from('BM6AAAAA', 'binary'))
    fs.writeFileSync(path.join(dir, 'note.txt'), 'not an image\n')
    const pdf = path.join(dir, 'doc.pdf')
    fs.writeFileSync(pdf, Buffer.from(buildPdf(2), 'latin1'))
    return { dir, tiny, bmp, pdf }
  }

  function engineStatus() {
    if (process.platform !== 'win32') {
      return { available: false, reason: `platform=${process.platform}（原生引擎按平台装包，本机没有）` }
    }
    if (!fs.existsSync(path.join(PLUGIN_DIR, 'node_modules', '@arcships', 'light-ocr', 'package.json'))) {
      return { available: false, reason: '依赖未安装（node_modules/@arcships/light-ocr 不存在）' }
    }
    return { available: true, reason: '' }
  }

  function createHost() {
    const tools = new Map()
    const injectCalls = []
    const effects = []
    const preStepHandlers = []
    const logs = { warn: [], debug: [], info: [], error: [] }
    const llm = {
      async resolveModelInfo(provider, model) {
        return {
          provider,
          id: model,
          name: model,
          inputModalities: model === 'text-only' ? ['text'] : ['text', 'image'],
        }
      },
    }
    const attachments = {
      imageHostPath: () => undefined,
      async readImage() { throw new Error('sandbox has no attachment store') },
    }
    const services = { llm, attachments }
    const scope = () => ({
      ...services,
      get: service => services[service],
      on: (event, handler) => {
        if (event === 'agent/pre-step') preStepHandlers.push(handler)
        return () => {}
      },
      effect: (fn) => {
        const disposer = fn()
        effects.push(disposer)
        return disposer
      },
    })
    const ctx = {
      logger: {
        warn: message => logs.warn.push(String(message)),
        debug: message => logs.debug.push(String(message)),
        info: message => logs.info.push(String(message)),
        error: message => logs.error.push(String(message)),
      },
      effect: (fn) => {
        const disposer = fn()
        effects.push(disposer)
        return disposer
      },
      inject: (deps, callback) => {
        injectCalls.push([...deps])
        callback(scope())
      },
      tools: {
        register: (tool) => {
          tools.set(tool.name, tool)
          return () => {}
        },
      },
    }
    return { ctx, tools, injectCalls, effects, preStepHandlers, logs, services, llm }
  }

  function describeTool(tool) {
    const parameters = tool.parameters ?? {}
    const schema = tool.output?.schema ?? {}
    const properties = schema.properties ?? {}
    let renderSample
    try {
      // An all-whitespace value is the branch each renderer treats specially.
      const blocks = tool.output?.render?.({}, { text: '   ' })
      renderSample = {
        isArray: Array.isArray(blocks),
        count: Array.isArray(blocks) ? blocks.length : 0,
        firstType: Array.isArray(blocks) ? (blocks[0]?.type ?? null) : null,
        firstTextIsString: Array.isArray(blocks) ? typeof blocks[0]?.text === 'string' : false,
        firstTextNonBlank: Array.isArray(blocks) ? String(blocks[0]?.text ?? '').trim().length > 0 : false,
      }
    } catch (error) {
      renderSample = { threw: String(error?.message ?? error) }
    }
    return {
      name: tool.name,
      hasExecute: typeof tool.execute === 'function',
      descriptionIsString: typeof tool.description === 'string' && tool.description.length > 0,
      paramKeys: Object.keys(parameters.properties ?? {}),
      requiredParams: Array.isArray(parameters.required) ? [...parameters.required] : [],
      schemaProperties: Object.keys(properties),
      schemaRequired: Array.isArray(schema.required) ? [...schema.required] : [],
      renderSample,
    }
  }

  async function probe(tool, args = {}) {
    const entry = { threw: false, isError: false, name: null, message: null, result: null, keys: null }
    try {
      const result = await tool.execute(args)
      entry.result = result
      entry.keys = result !== null && typeof result === 'object' ? Object.keys(result) : null
    } catch (error) {
      entry.threw = true
      entry.isError = error instanceof Error
      entry.name = error?.name ?? null
      entry.message = String(error?.message ?? error).slice(0, 400)
    }
    return entry
  }

  function runDisposers(effects) {
    const messages = []
    for (const dispose of effects) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch (error) {
        messages.push(String(error?.message ?? error))
      }
    }
    return { count: effects.length, threw: messages.length > 0, messages }
  }

  function staticFallback(error) {
    report.mode = 'static'
    report.reason = String(error?.message ?? error).slice(0, 200)
    const source = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8')
    report.sourceChecks = {
      name: /export const name\s*=/u.test(source),
      inject: /export const inject\s*=/u.test(source),
      config: /export const Config\s*=/u.test(source),
      apply: /export function apply\s*\(/u.test(source),
      register: /ctx\.tools\.register\(/u.test(source),
      tools: ['ocr_image', 'ocr_pdf', 'ocr_status'].filter(tool => source.includes(`'${tool}'`)),
    }
  }

  async function mountAndProbe() {
    // Anything that escapes into the process-wide handlers instead of the
    // caller's await is recorded and asserted on; without a handler here it
    // would abort the child and turn every test in this file into a crash.
    const unhandled = []
    const noteUnhandled = (value) => {
      unhandled.push(String(value?.stack ?? value?.message ?? value).slice(0, 300))
    }
    process.on('unhandledRejection', noteUnhandled)
    process.on('uncaughtException', noteUnhandled)

    let mod
    try {
      mod = await import(ENTRY)
    } catch (error) {
      // A missing host peer is the documented CI state: the plugin's contract
      // is that DSH provides it. Fall back to the static source contract.
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && /@deepseek-ai\//u.test(String(error.message))) {
        return staticFallback(error)
      }
      throw error
    }

    report.exported = {
      name: mod.name,
      inject: Array.isArray(mod.inject) ? mod.inject : null,
      config: typeof mod.Config,
      apply: typeof mod.apply,
      explainOcrError: typeof mod.explainOcrError,
    }
    report.engine = engineStatus()

    const originalCwd = process.cwd()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ocr-e2e-'))
    const fixtures = makeFixtures(dir)

    try {
      // autoOcr: off keeps the mount to tool registration alone; the engine
      // lane below is the only thing that starts a worker.
      const host = createHost()
      mod.apply(host.ctx, { autoOcr: 'off', timeoutMs: 60000, idleTimeoutMs: 0 })
      report.off = {
        injectCalls: host.injectCalls,
        preStep: host.preStepHandlers.length,
        effectCount: host.effects.length,
      }
      report.tools = Object.fromEntries([...host.tools].map(([toolName, tool]) => [toolName, describeTool(tool)]))

      const image = host.tools.get('ocr_image')
      const pdf = host.tools.get('ocr_pdf')
      // Relative paths resolve against the process working directory: the
      // probes below rely on that, so make the directory a file with them.
      process.chdir(dir)

      const probes = {}
      probes['ocr_image:no-args'] = await probe(image)
      probes['ocr_image:blank-path'] = await probe(image, { path: '   ' })
      probes['ocr_image:missing'] = await probe(image, { path: 'missing-image.png' })
      probes['ocr_image:directory'] = await probe(image, { path: dir })
      probes['ocr_image:pdf'] = await probe(image, { path: fixtures.pdf })
      probes['ocr_image:bmp'] = await probe(image, { path: fixtures.bmp })
      probes['ocr_image:txt'] = await probe(image, { path: 'note.txt' })

      probes['ocr_pdf:no-args'] = await probe(pdf)
      probes['ocr_pdf:blank-path'] = await probe(pdf, { path: '' })
      probes['ocr_pdf:missing'] = await probe(pdf, { path: 'missing-doc.pdf' })
      probes['ocr_pdf:not-pdf'] = await probe(pdf, { path: fixtures.tiny })
      probes['ocr_pdf:pages-garbage'] = await probe(pdf, { path: fixtures.pdf, pages: 'abc' })
      probes['ocr_pdf:pages-reversed'] = await probe(pdf, { path: fixtures.pdf, pages: '3-1' })
      probes['ocr_pdf:pages-zero'] = await probe(pdf, { path: fixtures.pdf, pages: '0' })

      if (report.engine.available) {
        probes['ocr_image:success'] = await probe(image, { path: fixtures.tiny })
        probes['ocr_pdf:success'] = await probe(pdf, { path: fixtures.pdf, pages: '1-2' })
      }
      report.probes = probes

      // Before disposal, so the reported worker state is the real one.
      report.statusOff = await probe(host.tools.get('ocr_status'))

      process.chdir(originalCwd)
      report.offDispose = runDisposers(host.effects)
    } finally {
      try { process.chdir(originalCwd) } catch { /* already there */ }
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* tmp */ }
    }

    // A second mount shows that the status block follows the configuration.
    const autoHost = createHost()
    mod.apply(autoHost.ctx, { autoOcr: 'auto' })
    report.statusAuto = await probe(autoHost.tools.get('ocr_status'))
    runDisposers(autoHost.effects)

    // Numbers here deliberately differ from every default, so a status block
    // that echoes the wrong setting cannot pass by coincidence.
    const customHost = createHost()
    mod.apply(customHost.ctx, { autoOcr: 'off', dpi: 300, maxChars: 43210 })
    report.statusCustom = await probe(customHost.tools.get('ocr_status'))
    runDisposers(customHost.effects)

    // The default mount: no config object at all, the way `Config` feeds it.
    const defaultHost = createHost()
    report.defaultApply = { threw: null, tools: 0, preStep: 0, injectCalls: [], dispose: { threw: false, messages: [] } }
    try {
      mod.apply(defaultHost.ctx)
    } catch (error) {
      report.defaultApply.threw = String(error?.message ?? error)
    }
    process.chdir(originalCwd)
    report.defaultApply.tools = defaultHost.tools.size
    report.defaultApply.preStep = defaultHost.preStepHandlers.length
    report.defaultApply.injectCalls = defaultHost.injectCalls
    report.defaultApply.dispose = runDisposers(defaultHost.effects)

    // smart mode: the modality bridge and its restoration on dispose.
    const smartHost = createHost()
    const originalResolver = smartHost.services.llm.resolveModelInfo
    const smart = { injectCalls: [], preStep: 0, originalModalities: null, bridgedModalities: null, rescopedAfterApply: false, restored: false, dispose: { threw: false, messages: [] }, logs: null }
    mod.apply(smartHost.ctx, { autoOcr: 'smart' })
    smart.injectCalls = smartHost.injectCalls
    smart.preStep = smartHost.preStepHandlers.length
    const originalInfo = await originalResolver('free', 'text-only')
    const bridged = await smartHost.services.llm.resolveModelInfo('free', 'text-only')
    smart.originalModalities = originalInfo?.inputModalities ?? null
    smart.bridgedModalities = bridged?.inputModalities ?? null
    smart.rescopedAfterApply = smartHost.services.llm.resolveModelInfo !== originalResolver
    smart.dispose = runDisposers(smartHost.effects)
    smart.restored = smartHost.services.llm.resolveModelInfo === originalResolver
    smart.logs = smartHost.logs
    report.smart = smart

    // Read after every probe and every mount: a late rejection still counts.
    report.unhandled = [...unhandled]
  }

  try {
    await mountAndProbe()
  } catch (error) {
    report.mode = 'crash'
    report.reason = String(error?.stack ?? error)
  }

  await new Promise((resolve) => {
    process.stdout.write(`${MARKER}${JSON.stringify(report)}\n`, resolve)
  })
  process.exit(report.mode === 'crash' ? 1 : 0)
}
