/**
 * Behaviour guard for autoOcr: 'decide' — the mode that asks the current
 * session model, per image, whether the main model should receive the original
 * picture, the OCR text, or both.
 *
 * Nothing here starts the OCR engine, calls a real model or reads a DSH
 * profile: the judge helpers are pure, and the runtime is driven by a fake
 * worker and a fake judge. What is pinned down is the contract the host relies
 * on — a failed judgement falls back to the auto heuristic instead of dropping
 * the image, a text-only model never pays for a judgement, and one verdict
 * covers every replay of the same attachment.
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

// ------------------------------------------------------------ mode and config

test('decide mode maps through and the judge settings keep their defaults', { skip: plugin === null }, () => {
  assert.equal(plugin.autoOcrMode({ autoOcr: 'decide' }), 'decide')
  assert.equal(plugin.autoOcrMode({ autoOcr: 'auto' }), 'auto')
  // 未知值（旧配置、手写错）仍按 always：不能静默关掉识别
  assert.equal(plugin.autoOcrMode({ autoOcr: 'nonsense' }), 'always')
  assert.equal(plugin.autoOcrMode({}), 'always')

  const defaults = plugin.Config({})
  assert.equal(defaults.autoOcr, 'always')
  assert.equal(defaults.autoOcrJudgeMaxTokens, 800)
  assert.equal(defaults.autoOcrJudgeEffort, '')
  assert.equal(defaults.autoOcrJudgeTimeoutMs, 45000)
  assert.equal(plugin.Config({ autoOcr: 'decide' }).autoOcr, 'decide')

  // 三个新配置项要能真的写进 Config，而不只是默认值对象里有
  const tuned = plugin.Config({ autoOcrJudgeMaxTokens: 512, autoOcrJudgeEffort: 'low', autoOcrJudgeTimeoutMs: 10000 })
  assert.equal(tuned.autoOcrJudgeMaxTokens, 512)
  assert.equal(tuned.autoOcrJudgeEffort, 'low')
  assert.equal(tuned.autoOcrJudgeTimeoutMs, 10000)
})

// ---------------------------------------------------------- decision parsing

test('parseRouteDecision accepts plain JSON, fenced JSON and JSON inside prose', { skip: plugin === null }, () => {
  assert.deepEqual(plugin.JUDGE_ROUTES, ['ocr', 'vision', 'both'])
  assert.deepEqual(plugin.parseRouteDecision('{"route":"ocr","reason":"纯文字页"}'), { route: 'ocr', reason: '纯文字页' })
  assert.deepEqual(plugin.parseRouteDecision('{"route":"vision"}'), { route: 'vision', reason: '' })
  assert.deepEqual(
    plugin.parseRouteDecision('```json\n{"route":"vision","reason":"代码截图"}\n```'),
    { route: 'vision', reason: '代码截图' },
  )
  assert.deepEqual(
    plugin.parseRouteDecision('```\n{"route":"both","reason":"图文混排"}\n```'),
    { route: 'both', reason: '图文混排' },
  )
  assert.deepEqual(
    plugin.parseRouteDecision('我的判断是：{"route":"both","reason":"图文混排"}，希望有帮助。'),
    { route: 'both', reason: '图文混排' },
  )

  // 大小写与空白：模型偶尔会多打空格、换行或把档位写大写
  assert.deepEqual(
    plugin.parseRouteDecision('  {"route":"  OCR  ","reason":"  纯文字   页面 "}  '),
    { route: 'ocr', reason: '纯文字 页面' },
  )
  assert.equal(plugin.parseRouteDecision('{"route":"VISION"}').route, 'vision')
})

test('parseRouteDecision rejects an unknown route or unparseable input', { skip: plugin === null }, () => {
  assert.equal(plugin.parseRouteDecision('{"route":"pdf","reason":"不是这三种"}'), null)
  assert.equal(plugin.parseRouteDecision('{"reason":"没有 route"}'), null)
  assert.equal(plugin.parseRouteDecision('{"route":123}'), null)
  assert.equal(plugin.parseRouteDecision('{"route":"ocr"'), null)
  assert.equal(plugin.parseRouteDecision('就这样吧'), null)
  // 模型什么都没说，或者说了空串
  assert.equal(plugin.parseRouteDecision(''), null)
  assert.equal(plugin.parseRouteDecision('   '), null)
  // 非字符串一律不猜
  assert.equal(plugin.parseRouteDecision(null), null)
  assert.equal(plugin.parseRouteDecision(undefined), null)
  assert.equal(plugin.parseRouteDecision(42), null)
  assert.equal(plugin.parseRouteDecision({ route: 'ocr' }), null)
  assert.equal(plugin.parseRouteDecision(['ocr']), null)
})

// ------------------------------------------------------------- effort choice

test('chooseJudgeEffort prefers the override, then the lowest declared effort', { skip: plugin === null }, () => {
  const info = { reasoning: { efforts: ['high', 'medium', 'low'] } }
  assert.equal(plugin.chooseJudgeEffort(info, 'high'), 'high', '显式覆盖优先')
  assert.equal(plugin.chooseJudgeEffort(info, ' high '), 'high', '覆盖值要 trim')
  assert.equal(plugin.chooseJudgeEffort(info, ''), 'low')
  assert.equal(plugin.chooseJudgeEffort(info, '   '), 'low', '全空白的覆盖等于没填')
  assert.equal(plugin.chooseJudgeEffort(info, undefined), 'low')
  // 没有 low 时按固定优先级选最低可用档，而不是数组里的第一个
  assert.equal(plugin.chooseJudgeEffort({ reasoning: { efforts: ['medium', 'minimal'] } }, ''), 'minimal')
  // 模型可以用对象声明档位
  assert.equal(plugin.chooseJudgeEffort({ reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } }, ''), 'low')
  // 没声明思考档位就不编一个出来
  assert.equal(plugin.chooseJudgeEffort({ reasoning: { efforts: [] } }, ''), undefined)
  assert.equal(plugin.chooseJudgeEffort({}, ''), undefined)
  assert.equal(plugin.chooseJudgeEffort(undefined, ''), undefined)
  assert.equal(plugin.chooseJudgeEffort({ reasoning: { efforts: 'low' } }, ''), undefined, 'efforts 必须是数组')
})

// ------------------------------------------------------------ judge prompt

test('buildJudgePrompt carries the OCR stats and a bounded excerpt, not the user question', { skip: plugin === null }, () => {
  const prompt = plugin.buildJudgePrompt({
    text: '题'.repeat(40),
    lineCount: 2,
    meanConfidence: 0.91234,
    coverage: 0.5,
    holeRatio: 0.314,
  }, { excerptChars: 10 })
  assert.match(prompt, /本地 OCR 统计/u)
  assert.match(prompt, /去空白字符数：40/u)
  assert.match(prompt, /OCR 行数：2/u)
  assert.match(prompt, /行均长：20\.0/u)
  assert.match(prompt, /平均置信度：0\.912/u)
  assert.match(prompt, /文字框覆盖面积：50\.0%/u)
  assert.match(prompt, /文字框内部空白占比：31%/u)
  assert.match(prompt, /看起来像代码：否/u)
  assert.match(prompt, /OCR 文本片段（已截断）/u)
  assert.match(prompt, /只输出 JSON/u)

  const code = plugin.buildJudgePrompt({ text: 'const a = 1\nconst b = 2', lineCount: 2 })
  assert.match(code, /看起来像代码：是/u)

  // 没有统计时如实写「未知」，没识别出文字就不硬塞片段
  const empty = plugin.buildJudgePrompt({ text: '' })
  assert.match(empty, /去空白字符数：0/u)
  assert.match(empty, /平均置信度：未知/u)
  assert.doesNotMatch(empty, /OCR 文本片段/u)
})

// ------------------------------------------------------------- createLlmJudge

function streamFrom(calls, chunks) {
  return (request) => {
    calls.push(request)
    return (async function* generate() {
      for (const chunk of chunks) yield chunk
    })()
  }
}

test('createLlmJudge sends the image and OCR prompt, then parses route, reason and elapsed time', { skip: plugin === null }, async () => {
  const calls = []
  const attachment = { attachmentId: 'img-judge' }
  const judge = plugin.createLlmJudge({
    getLlm: () => ({
      stream: streamFrom(calls, [
        { type: 'text-delta', text: '{"route":"both",' },
        { type: 'text-delta', text: '"reason":"图文混排"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]),
    }),
    getModelInfo: async (provider, model) => {
      assert.equal(provider, 'free')
      assert.equal(model, 'vision')
      return { reasoning: { efforts: ['high', 'low'] } }
    },
    settings: { autoOcrJudgeMaxTokens: 640, autoOcrJudgeEffort: '', autoOcrJudgeTimeoutMs: 5000 },
    logger: { debug: noop, warn: noop },
  })

  const result = await judge({
    selection: { provider: 'free', model: 'vision' },
    block: { type: 'image', attachment },
    measured: { text: '第一题\n第二题', lineCount: 2, meanConfidence: 0.91, coverage: 0.62, holeRatio: 0.2 },
    sessionId: 'session-test',
  })

  assert.equal(result.route, 'both')
  assert.equal(result.reason, '图文混排')
  assert.equal(result.judgeProvider, 'free')
  assert.equal(result.judgeModel, 'vision')
  assert.equal(result.judgeEffort, 'low')
  assert.ok(Number.isFinite(result.judgeElapsedMs) && result.judgeElapsedMs >= 0)

  assert.equal(calls.length, 1)
  const request = calls[0]
  assert.equal(request.provider, 'free')
  assert.equal(request.model, 'vision')
  assert.equal(request.system, plugin.JUDGE_SYSTEM_PROMPT)
  assert.equal(request.maxTokens, 640)
  assert.equal(request.reasoningEffort, 'low')
  assert.equal(request.sessionId, 'session-test', '当前会话 ID 必须带给模型，OpenCode Go 用它做路由')
  assert.ok(request.signal, '判定调用必须带超时 signal')

  assert.equal(request.messages.length, 1)
  const [message] = request.messages
  assert.equal(message.role, 'user')
  assert.deepEqual(message.content.map(block => block.type), ['image', 'text'])
  assert.equal(message.content[0].attachment, attachment, '附件引用必须原样透传给模型')
  assert.match(message.content[1].text, /本地 OCR 统计/u)
  assert.match(message.content[1].text, /OCR 行数：2/u)
  assert.match(message.content[1].text, /第一题/u)
  assert.match(message.content[1].text, /只输出 JSON/u)
})

test('createLlmJudge honors autoOcrJudgeEffort and omits reasoningEffort when the model declares no levels', { skip: plugin === null }, async () => {
  const calls = []
  const attachment = { attachmentId: 'img-effort' }
  const judge = plugin.createLlmJudge({
    getLlm: () => ({
      stream: streamFrom(calls, [
        { type: 'text-delta', text: '{"route":"ocr","reason":"纯文字"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]),
    }),
    getModelInfo: async () => ({}),
    settings: { autoOcrJudgeEffort: 'high' },
    logger: { debug: noop },
  })
  const result = await judge({
    selection: { provider: 'free', model: 'vision' },
    block: { type: 'image', attachment },
    measured: { text: 'x', lineCount: 1 },
  })
  assert.equal(result.route, 'ocr')
  assert.equal(result.reason, '纯文字')
  assert.equal(result.judgeEffort, 'high')
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(calls[0].maxTokens, 800, '没配 maxTokens 时用默认 800')

  const plainCalls = []
  const plain = plugin.createLlmJudge({
    getLlm: () => ({
      stream: streamFrom(plainCalls, [
        { type: 'text-delta', text: '{"route":"vision"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]),
    }),
    getModelInfo: async () => ({}),
    settings: {},
    logger: { debug: noop },
  })
  await plain({
    selection: { provider: 'free', model: 'vision' },
    block: { type: 'image', attachment: { attachmentId: 'img-plain' } },
    measured: {},
  })
  assert.equal('reasoningEffort' in plainCalls[0], false, '模型没声明思考档位就不该发')
  assert.equal(plainCalls[0].maxTokens, 800)
})

test('createLlmJudge rejects when no llm can be reached', { skip: plugin === null }, async () => {
  const block = { type: 'image', attachment: { attachmentId: 'img-nollm' } }
  const measured = { text: 'x', lineCount: 1 }
  const selection = { provider: 'free', model: 'vision' }

  const noLlm = plugin.createLlmJudge({ getLlm: () => null, logger: { debug: noop } })
  await assert.rejects(() => noLlm({ selection, block, measured }), /llm\.stream 不可用/u)

  const noStream = plugin.createLlmJudge({ getLlm: () => ({}), logger: { debug: noop } })
  await assert.rejects(() => noStream({ selection, block, measured }), /llm\.stream 不可用/u)

  const throwing = plugin.createLlmJudge({
    getLlm: () => { throw new Error('llm 服务未就绪') },
    logger: { debug: noop },
  })
  await assert.rejects(() => throwing({ selection, block, measured }), /llm 服务未就绪/u)

  // 没有模型选择就根本没得判
  const missingSelection = plugin.createLlmJudge({ getLlm: () => ({ stream: noop }), logger: { debug: noop } })
  await assert.rejects(() => missingSelection({ block, measured }), /判定模型未选择/u)
})

test('createLlmJudge rejects a model answer that carries no valid route', { skip: plugin === null }, async () => {
  const selection = { provider: 'free', model: 'vision' }
  const block = { type: 'image', attachment: { attachmentId: 'img-bad' } }
  for (const answer of ['我觉得应该给原图', '{"route":"pdf","reason":"不是这三种"}', '']) {
    const calls = []
    const judge = plugin.createLlmJudge({
      getLlm: () => ({
        stream: streamFrom(calls, [
          ...(answer === '' ? [] : [{ type: 'text-delta', text: answer }]),
          { type: 'finish', reason: { kind: 'stop' } },
        ]),
      }),
      logger: { debug: noop },
    })
    await assert.rejects(
      () => judge({ selection, block, measured: { text: 'x', lineCount: 1 } }),
      /没有返回可解析的 route/u,
      `必须拒绝不可用的回答：${JSON.stringify(answer)}`,
    )
    assert.equal(calls.length, 1)
  }
})

// ------------------------------------------------ createAutoOcrRuntime: judge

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

const codeScreen = [
  'invoice.js — 结算模块',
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

// The runtime only checks imageHostPath() exists when the attachment store
// already has the file; the engine is faked by the worker, so the bytes are
// never decoded. A real temp PNG keeps the test off the attachment service.
const samplePath = join(mkdtempSync(join(tmpdir(), 'dsh-ocr-decide-')), 'sample.png')
writeFileSync(samplePath, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
))

function imageMessage(attachmentId = 'img-1') {
  return [{
    role: 'user',
    content: [{ type: 'image', attachment: { attachmentId } }],
  }]
}

function fakeRuntime({ text = '', lineCount, stats = {}, decisions = null, judge = null, settings = {} } = {}) {
  const workerCalls = []
  const worker = {
    async request(request) {
      workerCalls.push(request)
      return {
        text,
        lineCount,
        characters: stats.characters ?? String(text).replace(/\s+/gu, '').length,
        meanConfidence: stats.meanConfidence ?? 0.95,
        coverage: stats.coverage ?? 0.62,
        holeRatio: stats.holeRatio ?? 0.28,
        elapsedMs: stats.elapsedMs ?? 42,
      }
    },
  }
  const attachments = {
    imageHostPath: () => samplePath,
    async readImage() { throw new Error('attachment store must not be read when imageHostPath answers') },
  }
  const runtime = plugin.createAutoOcrRuntime({
    worker,
    attachments,
    decisions,
    judge,
    settings: {
      autoOcrMaxImages: 8,
      autoOcrMaxChars: 12000,
      autoOcrDenseChars: 300,
      autoOcrDenseLines: 10,
      ...settings,
    },
    logger: { warn: noop, debug: noop },
  })
  return { runtime, workerCalls }
}

test('a vision verdict keeps the original image and returns the original message', { skip: plugin === null }, async () => {
  const judgeCalls = []
  const decisions = plugin.createDecisionLog(4)
  const { runtime, workerCalls } = fakeRuntime({
    text: uiScreenshot,
    lineCount: 5,
    decisions,
    judge: async (args) => {
      judgeCalls.push(args)
      return { route: 'vision', reason: '界面要看画面', judgeProvider: 'free', judgeModel: 'vision', judgeElapsedMs: 17 }
    },
  })
  const messages = imageMessage('img-vision')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
    sessionId: 'session-test',
  })

  assert.equal(out, messages, 'vision 不该产生改写，交回原对象')
  assert.equal(out[0].content[0].type, 'image')
  assert.equal(workerCalls.length, 1, '判定前必须先生成 OCR 统计')
  assert.equal(judgeCalls.length, 1)

  const [call] = judgeCalls
  assert.deepEqual(call.selection, { provider: 'free', model: 'vision' })
  assert.equal(call.block, messages[0].content[0], 'judge 拿到的必须是原 image block')
  assert.equal(call.measured.text, uiScreenshot)
  assert.equal(call.measured.lineCount, 5)
  assert.equal(call.measured.characters, uiScreenshot.replace(/\s+/gu, '').length)
  assert.equal(call.measured.meanConfidence, 0.95)
  assert.equal(call.measured.coverage, 0.62)
  assert.equal(call.measured.holeRatio, 0.28)
  assert.equal(call.measured.elapsedMs, 42)
  assert.equal(call.sessionId, 'session-test', 'pre-step 的会话 ID 要透传到判定调用')

  const [entry] = decisions.entries()
  assert.equal(entry.route, 'vision')
  assert.equal(entry.routeSource, 'judge')
  assert.equal(entry.reason, '界面要看画面')
  assert.equal(entry.judge, 'free/vision')
  assert.equal(entry.judgeElapsedMs, 17)
})

test('an ocr verdict replaces the image with one text block and never mutates the input', { skip: plugin === null }, async () => {
  const decisions = plugin.createDecisionLog(4)
  const { runtime } = fakeRuntime({
    text: examPage,
    lineCount: 14,
    decisions,
    judge: async () => ({ route: 'ocr', reason: '纯文字题页', judgeElapsedMs: 9 }),
  })
  const messages = imageMessage('img-ocr')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
  })

  assert.notEqual(out, messages)
  assert.notEqual(out[0], messages[0])
  assert.equal(out[0].content.length, 1)
  assert.equal(out[0].content[0].type, 'text')
  assert.match(out[0].content[0].text, /图片 1/u)
  assert.match(out[0].content[0].text, /OCR 文字/u)
  assert.equal(messages[0].content[0].type, 'image', '原消息不能被就地改写')

  const [entry] = decisions.entries()
  assert.equal(entry.route, 'ocr')
  assert.equal(entry.routeSource, 'judge')
})

test('a both verdict sends the OCR text and then the original image', { skip: plugin === null }, async () => {
  const decisions = plugin.createDecisionLog(4)
  const { runtime } = fakeRuntime({
    text: examPage,
    lineCount: 14,
    decisions,
    judge: async () => ({ route: 'both', reason: '图文混排', judgeElapsedMs: 11 }),
  })
  const messages = imageMessage('img-both')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
  })

  assert.notEqual(out, messages)
  assert.deepEqual(out[0].content.map(block => block.type), ['text', 'image'])
  assert.match(out[0].content[0].text, /原图/u)
  assert.match(out[0].content[0].text, /图片 1/u)
  assert.equal(out[0].content[1], messages[0].content[0], 'both 里的 image 块必须还是原来那块')

  const [entry] = decisions.entries()
  assert.equal(entry.route, 'both')
  assert.equal(entry.routeSource, 'judge')
  assert.equal(entry.reason, '图文混排')
})

test('a judged attachment is cached per attachment and judge model, so a replay does not ask again', { skip: plugin === null }, async () => {
  let judgeCalls = 0
  const decisions = plugin.createDecisionLog(8)
  const { runtime, workerCalls } = fakeRuntime({
    text: examPage,
    lineCount: 14,
    decisions,
    judge: async () => {
      judgeCalls += 1
      return { route: 'both', reason: '图文混排' }
    },
  })
  const policy = { visionModel: true, judge: { provider: 'free', model: 'vision' } }

  const first = await runtime.rewriteMessages(imageMessage('img-cache'), undefined, policy)
  assert.deepEqual(first[0].content.map(block => block.type), ['text', 'image'])
  assert.equal(judgeCalls, 1)

  // 历史消息每轮都会重新投影：同一个附件再来一次，判定结果应当复用
  const second = await runtime.rewriteMessages(imageMessage('img-cache'), undefined, policy)
  assert.equal(judgeCalls, 1, '同一附件、同一判定模型不该重复问模型')
  assert.deepEqual(second[0].content.map(block => block.type), ['text', 'image'])
  assert.equal(workerCalls.length, 1, 'OCR 结果也按附件复用')

  // 缓存键里有判定模型：换一个判定模型必须重新判
  const third = await runtime.rewriteMessages(imageMessage('img-cache'), undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision-2' },
  })
  assert.equal(judgeCalls, 2, '换了判定模型必须重新判')
  assert.deepEqual(third[0].content.map(block => block.type), ['text', 'image'])

  assert.deepEqual(decisions.entries().map(entry => entry.routeSource), ['judge', 'cache', 'judge'])
})

test('a failed judge falls back to the auto heuristic: a dense text page becomes OCR text', { skip: plugin === null }, async () => {
  let judgeCalls = 0
  const decisions = plugin.createDecisionLog(4)
  const { runtime } = fakeRuntime({
    text: examPage,
    lineCount: 14,
    decisions,
    judge: async () => {
      judgeCalls += 1
      throw new Error('判定模型超时')
    },
  })
  const messages = imageMessage('img-fallback-dense')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
  })

  assert.equal(judgeCalls, 1)
  assert.notEqual(out, messages)
  assert.equal(out[0].content.length, 1)
  assert.equal(out[0].content[0].type, 'text')
  assert.match(out[0].content[0].text, /图片 1/u)

  const [entry] = decisions.entries()
  assert.equal(entry.route, 'ocr')
  assert.equal(entry.routeSource, 'fallback')
  assert.match(entry.reason, /判定失败/u)

  // 兜底结果也按附件 + 模型缓存：历史消息重放时不再每轮重新调用失败的 judge。
  const again = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
  })
  assert.equal(judgeCalls, 1, '兜底缓存命中后不应再次调用 judge')
  assert.notEqual(again, messages)
  assert.equal(again[0].content[0].type, 'text')
  const second = decisions.entries().at(-1)
  assert.equal(second.route, 'ocr')
  assert.equal(second.routeSource, 'cache')
})

test('a failed judge falls back to the auto heuristic: a sparse screenshot stays an image', { skip: plugin === null }, async () => {
  const decisions = plugin.createDecisionLog(4)
  const { runtime } = fakeRuntime({
    text: uiScreenshot,
    lineCount: 5,
    decisions,
    judge: async () => { throw new Error('判定调用失败') },
  })
  const messages = imageMessage('img-fallback-sparse')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
  })

  assert.equal(out, messages, '判不了就按启发式留原图')
  assert.equal(out[0].content[0].type, 'image')
  const [entry] = decisions.entries()
  assert.equal(entry.route, 'vision')
  assert.equal(entry.routeSource, 'fallback')
})

test('a failed judge falls back to the auto heuristic: a code screenshot stays an image', { skip: plugin === null }, async () => {
  const decisions = plugin.createDecisionLog(4)
  const { runtime } = fakeRuntime({
    text: codeScreen,
    lineCount: 23,
    decisions,
    judge: async () => { throw new Error('判定调用失败') },
  })
  const messages = imageMessage('img-fallback-code')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: true,
    judge: { provider: 'free', model: 'vision' },
  })

  assert.equal(out, messages, '代码截图不该被拆成文字')
  const [entry] = decisions.entries()
  assert.equal(entry.route, 'vision')
  assert.equal(entry.routeSource, 'fallback')
  assert.match(entry.reason, /代码截图/u)
})

test('a text-only model never reaches the judge and always receives OCR text', { skip: plugin === null }, async () => {
  let judgeCalls = 0
  const decisions = plugin.createDecisionLog(4)
  const { runtime, workerCalls } = fakeRuntime({
    text: uiScreenshot,
    lineCount: 5,
    decisions,
    judge: async () => {
      judgeCalls += 1
      return { route: 'vision', reason: '不该被调用' }
    },
  })
  const messages = imageMessage('img-text-only')
  const out = await runtime.rewriteMessages(messages, undefined, {
    visionModel: false,
    judge: { provider: 'free', model: 'vision' },
  })

  assert.notEqual(out, messages)
  assert.equal(out[0].content.length, 1)
  assert.equal(out[0].content[0].type, 'text')
  assert.match(out[0].content[0].text, /图片 1/u)
  assert.equal(judgeCalls, 0, '纯文本模型一律 OCR，不付判定调用')
  assert.equal(workerCalls.length, 1)
  assert.equal(decisions.entries().length, 0, '纯文本模型走的是 OCR 主路径，不写判定日志')
})
