/**
 * Behaviour guard for autoOcr: 'smart' — the mode that only rewrites a pasted
 * image into OCR text when the selected model cannot see the picture itself.
 *
 * The decision needs no host: the mode mapping and the modality tracker are
 * pure. The wiring is checked against a fake Cordis context, because the bug
 * this catches is a wiring one — a smart mode that quietly OCRs a vision model
 * (losing the picture) or ships an image to a text-only route (which dsh-llm
 * projects away, or the endpoint rejects).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

let plugin = null
try {
  plugin = await import(new URL('../index.js', import.meta.url).href)
} catch (error) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND' && /@deepseek-ai\//u.test(String(error.message))) {
    plugin = null // host peer not installed: same skip contract as package.test
  } else {
    throw error
  }
}

const noop = () => {}

function fakeHost({ nativeImage = {}, signal = undefined } = {}) {
  const preStepHandlers = []
  const cleanups = []
  const resolved = []
  const tools = new Map()
  const services = {
    llm: {
      async resolveModelInfo(provider, model) {
        resolved.push(`${provider}/${model}`)
        const modalities = nativeImage[`${provider}/${model}`]
        return { provider, id: model, name: model, ...modalities === undefined ? {} : { inputModalities: modalities } }
      },
    },
    attachments: {
      // No host path and a failing binary read: the OCR attempt then ends in the
      // documented "[图片 N：本地 OCR 失败…]" text, without spawning a worker.
      imageHostPath: () => undefined,
      async readImage() { throw new Error('no attachment store in this test') },
    },
  }
  const scope = () => ({
    ...services,
    get: name => services[name],
    on: (event, handler) => { if (event === 'agent/pre-step') preStepHandlers.push(handler); return noop },
    effect: fn => { cleanups.push(fn()) },
  })
  const ctx = {
    logger: { warn: noop, info: noop, debug: noop, error: noop },
    effect: fn => { cleanups.push(fn()) },
    inject: (_deps, callback) => callback(scope()),
    tools: { register: tool => { tools.set(tool.name, tool); return noop } },
  }
  return { ctx, preStepHandlers, cleanups, resolved, signal, tools }
}

function imageMessage() {
  return [{
    role: 'user',
    content: [{ type: 'image', attachment: { attachmentId: 'img-1' } }],
  }]
}

async function runPreStep(handlers, messages, modelSelection) {
  const payload = { modelSelection, signal: undefined }
  const next = async () => ({ kind: 'enter', messages })
  let decision
  for (const handler of handlers) decision = await handler(payload, next)
  return decision
}

test('autoOcrMode keeps the four documented modes', { skip: plugin === null }, () => {
  assert.equal(plugin.autoOcrMode({ autoOcr: 'off' }), 'off')
  assert.equal(plugin.autoOcrMode({ autoOcr: 'always' }), 'always')
  assert.equal(plugin.autoOcrMode({ autoOcr: 'smart' }), 'smart')
  assert.equal(plugin.autoOcrMode({ autoOcr: 'auto' }), 'auto')
  // 未知值（旧配置、手写错）按最安全的默认走，不静默关闭识别
  assert.equal(plugin.autoOcrMode({ autoOcr: 'nonsense' }), 'always')
  assert.equal(plugin.autoOcrMode({}), 'always')
})

test('modelAcceptsImages only trusts an explicit image declaration', { skip: plugin === null }, () => {
  assert.equal(plugin.modelAcceptsImages({ inputModalities: ['text', 'image'] }), true)
  assert.equal(plugin.modelAcceptsImages({ inputModalities: ['image'] }), true)
  assert.equal(plugin.modelAcceptsImages({ inputModalities: ['text'] }), false)
  // 声明缺失：dsh-llm 会当作「不限制」，但把图片发给一个没声明过的端点风险更大
  assert.equal(plugin.modelAcceptsImages({}), false)
  assert.equal(plugin.modelAcceptsImages(undefined), false)
  assert.equal(plugin.modelAcceptsImages({ inputModalities: 'image' }), false)
})

test('modality tracker answers per model and says null when it never saw one', { skip: plugin === null }, () => {
  const tracker = plugin.createModalityTracker()
  tracker.record('free', 'vision-model', { inputModalities: ['text', 'image'] })
  tracker.record('free', 'text-model', { inputModalities: ['text'] })

  assert.equal(tracker.nativeImage({ provider: 'free', model: 'vision-model' }), true)
  assert.equal(tracker.nativeImage({ provider: 'free', model: 'text-model' }), false)
  assert.equal(tracker.nativeImage({ provider: 'free', model: 'never-seen' }), null)
  assert.equal(tracker.nativeImage(null), null)
  assert.equal(tracker.nativeImage({ provider: 'free' }), null)

  // 同一路由换了模型能力：后一次解析覆盖前一次，不留下过期答案
  tracker.record('free', 'text-model', { inputModalities: ['text', 'image'] })
  assert.equal(tracker.nativeImage({ provider: 'free', model: 'text-model' }), true)
  assert.deepEqual(
    tracker.entries().map(entry => `${entry.provider}/${entry.model}:${entry.acceptsImages}`),
    ['free/vision-model:true', 'free/text-model:true'],
  )

  const tiny = plugin.createModalityTracker(2)
  tiny.record('p', 'a', { inputModalities: ['text'] })
  tiny.record('p', 'b', { inputModalities: ['text'] })
  tiny.record('p', 'c', { inputModalities: ['text'] })
  assert.equal(tiny.nativeImage({ provider: 'p', model: 'a' }), null, '最旧的一条必须被淘汰')
  assert.equal(tiny.nativeImage({ provider: 'p', model: 'c' }), false)
})

test('smart mode leaves a vision-capable model alone', { skip: plugin === null }, async () => {
  const host = fakeHost({ nativeImage: { 'free/vision': ['text', 'image'] } })
  plugin.apply(host.ctx, { autoOcr: 'smart' })
  assert.equal(host.preStepHandlers.length, 1)

  const messages = imageMessage()
  const decision = await runPreStep(host.preStepHandlers, messages, { provider: 'free', model: 'vision' })
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages, messages, '原图必须原样进入步骤')
  assert.deepEqual(host.resolved, ['free/vision'])
})

test('smart mode rewrites for a text-only model', { skip: plugin === null }, async () => {
  const host = fakeHost({ nativeImage: { 'free/text': ['text'] } })
  plugin.apply(host.ctx, { autoOcr: 'smart' })

  const messages = imageMessage()
  const decision = await runPreStep(host.preStepHandlers, messages, { provider: 'free', model: 'text' })
  assert.notEqual(decision.messages, messages)
  const content = decision.messages[0].content
  assert.equal(content[0].type, 'text')
  assert.match(content[0].text, /图片 1/u)
})

test('smart mode assumes text-only when the model was never resolved', { skip: plugin === null }, async () => {
  // 没有 nativeImage 条目：适配器会返回不带 inputModalities 的 info
  const host = fakeHost()
  plugin.apply(host.ctx, { autoOcr: 'smart' })
  const messages = imageMessage()
  const decision = await runPreStep(host.preStepHandlers, messages, { provider: 'free', model: 'unknown' })
  assert.notEqual(decision.messages, messages)
  assert.equal(decision.messages[0].content[0].type, 'text')
})

test('always mode rewrites even when the model can see images', { skip: plugin === null }, async () => {
  const host = fakeHost({ nativeImage: { 'free/vision': ['text', 'image'] } })
  plugin.apply(host.ctx, { autoOcr: 'always' })
  const messages = imageMessage()
  const decision = await runPreStep(host.preStepHandlers, messages, { provider: 'free', model: 'vision' })
  assert.notEqual(decision.messages, messages)
  assert.equal(decision.messages[0].content[0].type, 'text')
})

test('off mode installs no pre-step hook at all', { skip: plugin === null }, () => {
  const host = fakeHost()
  plugin.apply(host.ctx, { autoOcr: 'off' })
  assert.equal(host.preStepHandlers.length, 0)
})

// ---------------------------------------------------------------- auto mode
// 'auto' is the content-based half: a vision model keeps a screenshot, but a
// page of questions becomes text. Density is a pure predicate, so it is tested
// directly; the runtime decision is tested with a fake worker that returns a
// canned page of text.

const examPage = [
  '1. 已知函数 f(x)=x^2-4x+3，求其最小值。',
  '2. 下列各式中，属于一元二次方程的是（  ）',
  'A. x+y=1   B. x^2+2x=0   C. 1/x=2   D. x^3=8',
  '3. 计算：(a+b)^2-(a-b)^2 的结果是（  ）',
  '4. 若关于 x 的方程 x^2-2x+m=0 有两个不相等的实数根，则 m 的取值范围是（  ）',
  '5. 抛物线 y=2(x-1)^2+3 的顶点坐标是（  ）',
  '6. 已知等差数列 {a_n} 中 a_1=2，公差 d=3，则 a_10=（  ）',
  '7. 在直角三角形中，两直角边分别为 3 和 4，则斜边长为（  ）',
  '8. 化简：(x^2-9)/(x+3)=（  ）',
  '9. 已知 sin A=3/5，且 A 为锐角，则 cos A=（  ）',
  '10. 某商品原价 200 元，先涨价 10%，再降价 10%，现价为（  ）',
  '11. 求不等式 2x-5<3 的解集，并在数轴上表示。',
  '12. 一个半径为 5 的圆中，圆心角为 60° 的扇形面积是（  ）',
  '13. 已知一次函数 y=kx+b 过点 (1,3) 和 (2,5)，求 k 与 b。',
].join('\n')

const uiScreenshot = [
  '设置',
  '通用',
  '外观',
  '快捷键',
  '关于',
].join('\n')

// ocrAttachment only reads from disk when imageHostPath() answers nothing; give it
// a real file so these tests never touch the attachment store. The engine itself
// is faked by the worker, so the bytes are never decoded.
const samplePath = join(mkdtempSync(join(tmpdir(), 'dsh-ocr-test-')), 'sample.png')
writeFileSync(samplePath, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
))
// 一个 WebP 文件头就够：工具在解字节之前就该按扩展名拦下来。
const webpPath = join(mkdtempSync(join(tmpdir(), 'dsh-ocr-test-')), 'screenshot.webp')
writeFileSync(webpPath, Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 ', 'binary'))

const codeScreen = [
  "invoice.js — 结算模块",
  "import { round } from './money.js'",
  '// 计算订单金额：先算小计，再叠加税费',
  'export function calculateInvoice(items, taxRate) {',
  '  const subtotal = items.reduce((sum, item) => {',
  '    return sum + item.price * item.quantity',
  '  }, 0)',
  '  const tax = round(subtotal * taxRate, 2)',
  '  if (total > 100000) throw new Error("金额超出上限")',
  '  return { subtotal, tax, total }',
  '}',
  'console.log(calculateInvoice(orders, 0.06))',
].join('\n')

function fakeRuntime({ text, lineCount, throws = false, decisions = null, confidence, holeRatio, settings = {} } = {}) {
  const calls = []
  const worker = {
    async request(request) {
      calls.push(request)
      if (throws) throw new Error('engine exploded')
      return {
        text,
        lineCount,
        ...confidence === undefined ? {} : { meanConfidence: confidence },
        ...holeRatio === undefined ? {} : { holeRatio },
      }
    },
  }
  const attachments = { imageHostPath: () => samplePath, async readImage() { throw new Error('not used') } }
  const runtime = plugin.createAutoOcrRuntime({
    worker,
    attachments,
    decisions,
    settings: { autoOcrMaxImages: 8, autoOcrMaxChars: 12000, autoOcrDenseChars: 300, autoOcrDenseLines: 10, ...settings },
    logger: { warn: noop, debug: noop },
  })
  return { runtime, calls }
}

test('measureDocument counts characters without whitespace', { skip: plugin === null }, () => {
  assert.deepEqual(plugin.measureDocument('  第 1 题\n\n第 2 题 ', 2), { characters: 6, lines: 2 })
  // 引擎没给行数时按换行自己数
  assert.equal(plugin.measureDocument('a\nb\n\nc', undefined).lines, 3)
})

test('the decision log is bounded and hands back a copy', { skip: plugin === null }, () => {
  const log = plugin.createDecisionLog(3)
  for (let i = 1; i <= 5; i += 1) log.push({ index: i, characters: i, lines: i, dense: i > 3 })
  const entries = log.entries()
  assert.deepEqual(entries.map(entry => entry.index), [3, 4, 5])
  entries.push({ index: 99 })
  assert.equal(log.entries().length, 3, '外部改动不能影响内部记录')
})

test('auto mode records what it decided, so thresholds can be tuned', { skip: plugin === null }, async () => {
  const decisions = plugin.createDecisionLog(4)
  const { runtime } = fakeRuntime({ text: examPage, lineCount: 14, decisions, confidence: 0.95 })
  await runtime.rewriteMessages(imageMessage(), undefined, { visionModel: true, denseOnly: true })
  const [entry] = decisions.entries()
  assert.equal(entry.dense, true)
  assert.equal(entry.lines, 14)
  assert.ok(entry.characters > 300)
  assert.equal(entry.confidence, 0.95)
})

test('isDenseDocument needs both enough characters and enough lines', { skip: plugin === null }, () => {
  assert.equal(plugin.isDenseDocument(examPage, 14), true)
  assert.equal(plugin.isDenseDocument(uiScreenshot, 5), false)
  // 长条聊天截图：行多字少 —— 不算密，别把你想看的东西换成文字
  const chat = Array.from({ length: 40 }, (_, i) => `第 ${i} 条`).join('\n')
  assert.equal(plugin.isDenseDocument(chat, 40), false)
  // 一屏长行代码：字多行少 —— 也不算密
  assert.equal(plugin.isDenseDocument('x'.repeat(2000), 3), false)
  // 光秃秃的一张照片
  assert.equal(plugin.isDenseDocument('', 0), false)
  // 行数缺失时按换行自己数
  assert.equal(plugin.isDenseDocument(examPage, undefined), true)
  // 阈值可以调
  assert.equal(plugin.isDenseDocument(uiScreenshot, 5, { chars: 5, lines: 2 }), true)
})

test('auto mode replaces a vision model\'s dense page with text', { skip: plugin === null }, async () => {
  const { runtime } = fakeRuntime({ text: examPage, lineCount: 14, holeRatio: 0.28 })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: true })
  assert.notEqual(out, messages)
  assert.equal(out[0].content[0].type, 'text')
  assert.match(out[0].content[0].text, /OCR 文字/u)
})

test('auto mode keeps a dense page that carries a figure or table', { skip: plugin === null }, async () => {
  // 实测：带几何图/图表/表格的题页 0.61~0.67，纯文字题页 0.28~0.31
  const { runtime } = fakeRuntime({ text: examPage, lineCount: 14, holeRatio: 0.67 })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: true })
  assert.equal(out, messages, '图会整块消失，宁可让模型看图')

  const off = fakeRuntime({ text: examPage, lineCount: 14, holeRatio: 0.67, settings: { autoOcrDetectFigures: false } })
  const forced = await off.runtime.rewriteMessages(imageMessage(), undefined, { visionModel: true, denseOnly: true })
  assert.notEqual(forced, messages, '关掉 autoOcrDetectFigures 就该照常转文字')
  assert.equal(forced[0].content[0].type, 'text')
})

test('auto mode leaves a sparse screenshot as an image', { skip: plugin === null }, async () => {
  const { runtime } = fakeRuntime({ text: uiScreenshot, lineCount: 5 })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: true })
  assert.equal(out, messages, '不该改写：模型要能看到这张图')
  assert.equal(out[0].content[0].type, 'image')
})

test('smart mode never pays for OCR on a vision model', { skip: plugin === null }, async () => {
  const { runtime, calls } = fakeRuntime({ text: examPage, lineCount: 14 })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: false })
  assert.equal(out, messages)
  assert.equal(calls.length, 0)
})

test('a text-only model still gets text even for a sparse screenshot', { skip: plugin === null }, async () => {
  const { runtime } = fakeRuntime({ text: uiScreenshot, lineCount: 5 })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: false })
  assert.notEqual(out, messages)
  assert.equal(out[0].content[0].type, 'text')
})

test('a failed pre-OCR keeps the image instead of a placeholder', { skip: plugin === null }, async () => {
  const { runtime } = fakeRuntime({ throws: true })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: true })
  assert.equal(out, messages, '判断不了密不密，就把图交给模型，不要写「OCR 失败」到对话里')
})

test('auto mode flags text it is not sure about', { skip: plugin === null }, async () => {
  const low = fakeRuntime({ text: examPage, lineCount: 14, confidence: 0.62 })
  const lowOut = await low.runtime.rewriteMessages(imageMessage(), undefined, { visionModel: true, denseOnly: true })
  assert.match(lowOut[0].content[0].text, /置信度偏低/u)

  const sure = fakeRuntime({ text: examPage, lineCount: 14, confidence: 0.96 })
  const sureOut = await sure.runtime.rewriteMessages(imageMessage(), undefined, { visionModel: true, denseOnly: true })
  assert.doesNotMatch(sureOut[0].content[0].text, /置信度偏低/u)
})

test('looksLikeCode only fires on lines shaped like source code', { skip: plugin === null }, () => {
  assert.equal(plugin.looksLikeCode(codeScreen), true)
  assert.equal(plugin.looksLikeCode(examPage), false)
  assert.equal(plugin.looksLikeCode(uiScreenshot), false)
  assert.equal(plugin.looksLikeCode(''), false)
  // 英文散文不算代码：判据只看行的形状，不看语言
  assert.equal(plugin.looksLikeCode('Read the passage and answer the questions below.\nWhich is correct?'), false)
})

test('auto mode keeps a code screenshot as an image', { skip: plugin === null }, async () => {
  const decisions = plugin.createDecisionLog(3)
  const { runtime } = fakeRuntime({
    text: codeScreen.replace(/"/gu, 'x'), lineCount: 23, decisions, confidence: 0.95,
  })
  const messages = imageMessage()
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: true })
  assert.equal(out, messages, '代码截图不该被拆成文字')
  assert.equal(decisions.entries()[0].reason, '代码截图')
})

test('autoOcrDetectCode: false goes back to plain density', { skip: plugin === null }, async () => {
  const { runtime } = fakeRuntime({ text: codeScreen, lineCount: 23, settings: { autoOcrDetectCode: false } })
  const out = await runtime.rewriteMessages(imageMessage(), undefined, { visionModel: true, denseOnly: true })
  assert.notEqual(out, imageMessage())
  assert.equal(out[0].content[0].type, 'text')
})

test('images past the per-message limit survive for a vision model', { skip: plugin === null }, async () => {
  const { runtime } = fakeRuntime({ text: uiScreenshot, lineCount: 5 })
  const messages = [{
    role: 'user',
    content: Array.from({ length: 3 }, (_, i) => ({ type: 'image', attachment: { attachmentId: `img-${i}` } })),
  }]
  const out = await runtime.rewriteMessages(messages, undefined, { visionModel: true, denseOnly: true })
  assert.equal(out, messages)
  assert.equal(out[0].content.length, 3)
})

// ------------------------------------------------------------- formats
// The engine only decodes PNG/JPEG. Handing it a WebP/BMP used to surface the
// engine's own sentence, which tells a user nothing about what to do.

test('explainOcrError turns the engine format complaint into an instruction', { skip: plugin === null }, () => {
  const raw = new Error('Input is not a supported JPEG or PNG image')
  assert.match(plugin.explainOcrError(raw, 'C:/x/截图.png'), /不是 PNG\/JPEG/u)
  assert.match(plugin.explainOcrError(raw, 'C:/x/截图.png'), /另存为 PNG/u)
  assert.match(plugin.explainOcrError(raw, 'C:/x/截图.webp'), /WebP/u)
  // 其它错误原样透出，不要吞掉真实原因
  assert.equal(plugin.explainOcrError(new Error('OCR worker 退出（code=1）')), 'OCR worker 退出（code=1）')
})

test('ocr_image rejects formats the engine cannot decode, with the fix', { skip: plugin === null }, async () => {
  const host = fakeHost()
  plugin.apply(host.ctx, { autoOcr: 'off' })
  const tool = host.tools.get('ocr_image')
  assert.ok(tool, 'ocr_image 必须注册')
  await assert.rejects(() => tool.execute({ path: webpPath }), (error) => {
    assert.match(String(error.message), /WebP/u)
    assert.match(String(error.message), /PNG/u)
    return true
  })
})

test('warmup is an opt-in flag and the old config keeps working', { skip: plugin === null }, () => {
  // Config 是 schemastery 的校验器：调用一次就得到「旧配置 + 新默认值」的结果，
  // 这条测的是「不写配置也能正常加载」，以及新开关默认值没被改错。
  const defaults = plugin.Config({})
  assert.equal(defaults.warmup, false, '预热必须默认关闭：不是每个人都希望常驻一个 Node')
  assert.equal(defaults.autoOcr, 'always')
  assert.equal(defaults.autoOcrDetectCode, true)
  assert.equal(defaults.autoOcrDetectFigures, true)
  assert.equal(defaults.autoOcrDenseChars, 300)
  assert.equal(defaults.autoOcrDenseLines, 10)
  assert.equal(plugin.Config({ warmup: true }).warmup, true)
  assert.equal(plugin.Config({ autoOcrDetectFigures: false }).autoOcrDetectFigures, false)
})
