# dsh-ocr-light

[English](README.en.md) · **中文**

给 DeepSeek Harness 及所有支持 MCP 的 AI 宿主提供的**本地离线 OCR**：截图、照片、扫描 PDF 直接转文字，**不花额度、不联网、不走视觉模型**。

### 全宿主 MCP 接入（Antigravity / Claude Code / Codex / Cursor / OpenCode / DSH）

仓库内置零依赖 stdio MCP 服务（`bin/mcp-server.mjs` + `server.json`，按需拉起 `worker.mjs`，`ocr_status` 无需预加载 ONNX）：

```json
{
  "mcpServers": {
    "dsh-ocr-light": {
      "command": "node",
      "args": ["/path/to/dsh-ocr-light/bin/mcp-server.mjs"]
    }
  }
}
```

![dsh-ocr-light 工作流与实测性能](assets/demo.svg)

引擎是 [light-ocr](https://github.com/arcships/light-ocr)（667★，Apache-2.0）：PP-OCRv6 Small + ONNX Runtime，自带模型与 PDF 渲染，npm 一次装好、无需再下载。

## 三个工具

| 工具 | 用途 |
|---|---|
| `ocr_image` | 识别 PNG / JPEG 里的文字（BMP/TIFF/WebP/GIF 会直接提示另存为 PNG——引擎只解这两种） |
| `ocr_pdf` | PDF 逐页转文字，支持 `pages: "1-3,5"`、`dpi` |
| `ocr_status` | 查看插件/引擎版本、worker 状态、实际使用的 Node、最近几次判定 |

## 粘贴图自动 OCR（默认 always，可选 auto / smart / decide / off）

聊天里粘贴/拖入的图片，在**发给模型之前**按 `autoOcr` 的模式处理。历史消息重新投影时按附件 ID 命中缓存，不会重复识别。

| `autoOcr` | 行为 | 适合 |
|---|---|---|
| `always`（默认） | 所有图片都换成 OCR 文字 | 纯文本模型，想省图片 token |
| `auto` | 模型能看图时**再看图片内容**：一整页题目/合同/扫描件才换文字，普通截图原图直发；模型不能看图时一律换文字 | 平时一边问题目一边问「这张图是什么」 |
| `smart` | 模型能看图就**原图直发**，纯文本模型才换文字 | 模型总是视觉模型，图片基本是给你看画面 |
| `decide` | 模型能看图时，先做本地 OCR 拿统计，再由**当前会话模型**逐图判断：`vision` 送原图、`ocr` 换 OCR 文字、`both` 原图 + OCR 文字一起送；判定失败回落 `auto` 启发式；纯文本模型不判定、一律换文字 | 希望模型自己决定原图 / OCR / 两者，且当前模型支持看图 |
| `off` | 完全不碰，原图按原样交给模型 | 模型总是支持看图，且你要自己决定 |

`auto` 的「文字很密」判定：去掉空白后 ≥ `autoOcrDenseChars`（默认 300）**且**行数 ≥ `autoOcrDenseLines`（默认 10）。两条同时满足才算——一张长条聊天截图行数很多但字数少，不会被换成文字。判定用的是本地预识别（0.2–2.7 秒/张，同一附件只算一次），识别失败就按原图发送，不会往对话里写一行「OCR 失败」。

**代码截图例外**：即使字数够了，只要 ≥30% 的行长得像源码（`const`/`return`/以 `;` `{` `}` 结尾/`=>` 之类），也留原图。理由是 OCR 会把行号混进正文、丢掉 `{` 和缩进，模型读一段被拆坏的代码比直接看图更差。判据只看行的形状、不看语言，英文试卷照常识别；不想要这个例外就设 `autoOcrDetectCode: false`。

**带图形的整页题也例外**：几何题、化学图表、表格在 OCR 文字里会整块消失，只剩题干。worker 会把每一行文字框铺到 32×32 网格上，统计「文字包围盒内部没有任何文字覆盖的格子」占比——纯文字题页实测 0.28～0.34，带图/表题页 0.61～0.72，中间取 0.45 当分界（两侧各留 0.11 以上余量），超过就留原图。不想要这个例外就设 `autoOcrDetectFigures: false`。

### decide：让当前会话模型逐图选送法

`decide` 不靠阈值猜，而是把原图和本地 OCR 统计一起交给当前会话模型，让它自己选这张图怎么送：

| 判定 | 送给模型的输入 |
|---|---|
| `vision` | 原图直发，不做文字替换 |
| `ocr` | 只送 OCR 文字（原图被替换掉） |
| `both` | 先送 OCR 文字（注明「同条消息附原图，版面/图形以原图为准」），再送原图 |

流程与边界：

- 先做本地 OCR 拿统计（去空白字符数、行数、平均置信度、文字框覆盖率、空白占比、代码特征，外加最多 1200 字的 OCR 文本片段），再调用当前会话模型逐图判定。**判定只看原图和 OCR 统计，不看用户本次问题**——缓存命中时同一张图换问题不会重问，换了模型才会重新判。
- 判定调用是一个很短的 JSON 请求：系统提示只允许输出 `{"route":"ocr|vision|both","reason":"..."}`，模型把 JSON 包在 Markdown 代码块里、或前后多一句说明也能解析。
- 只有**当前模型自己看得见图**（适配器声明了 `image`）才判定；纯文本模型不判定、一律换文字（模型未声明 `image` 按纯文本处理）。判定会多一次真实的模型调用，按当前模型计费；本地 OCR 本身仍然离线、免费。
- 判定请求是独立的短调用，会带上当前会话 ID（只用于接口路由；OpenCode Go 这类按 `x-opencode-session` 路由的接口缺了它会直接 400）。会话历史、用户本次问题、工具调用都不在判定请求里。
- 判定失败、超时（`autoOcrJudgeTimeoutMs`）、返回内容无法解析时，回落 `auto` 的规则式判定：密文字页换文字，代码截图 / 带图形页留原图；失败或超时不会导致消息发不出去。注意判定发生在发消息之前，主消息会等待判定完成，单张最多约 `autoOcrJudgeTimeoutMs`，多张图串行叠加——嫌慢就把超时调小，或改用 `auto` / `smart` 省掉判定调用。本地预识别失败也按原图发送。
- 判定结果按「附件 + provider + model」缓存（最多 200 条）：成功结果在当前插件生命周期内复用；判定失败/超时后的兜底结果也缓存 5 分钟，避免历史图片每一轮都重新判定，5 分钟后同一张图再次出现会重试。换成别的模型会重新判一次。
- 和 `auto` 的区别：`auto` 是固定阈值（字符数、行数、代码/图形例外）的规则判定，零额外模型调用；`decide` 由模型逐图判断，每张新图多一次短调用，换来更贴合内容的送法选择。

### 阈值怎么调（`ocr_status` 里看）

`ocr_status` 在 `auto` 模式下多一行「最近判定」，例如：

```
最近判定：图片 1：623 字 / 27 行　置信 0.96　空白 34%　1.3s → 换文字；图片 2：302 字 / 32 行　置信 0.94　空白 67%　1.0s → 原图（页面含图形/表格）
```

`decide` 模式下 `ocr_status` 还会多两行——判定配置和最近判定（括号里是 route 目标、来源、reason、失败原因、judge 与耗时）：

```
判定：当前会话模型；effort=自动最低档　maxTokens=800　超时=45000ms；失败回落 auto 规则
最近判定：图片 1：623 字 / 27 行　置信 0.96　空白 34%　1.3s → 原图 + OCR 文字（模型判定，整页带图题；free/vision 1.8s）
```

来源是「模型判定 / 缓存 / 兜底」：显示「兜底」并带「失败：…」说明判定调用失败、超时或没解析出 route（例如 OpenCode Go 缺 `x-opencode-session` 的报错），可按需调大 `autoOcrJudgeTimeoutMs` / `autoOcrJudgeMaxTokens`，或用 `autoOcrJudgeEffort` 指定模型支持的档位；只是 route 不合意，就把 `autoOcr` 切回 `auto`（按阈值规则）或 `smart`（能看图就原图直发）。

数字来自引擎的真实版面统计：字符数（去空白）、行数、平均识别置信度、`holeRatio`（空白占比），另外 worker 还会给出 `coverage`（所有文字行外框面积 / 全图面积）和原图宽高。判定错了两边都能改：

- 考题截图**没**被换成文字 → 把 `autoOcrDenseChars` / `autoOcrDenseLines` 调小；
- 想看画面的截图**被**换成了文字 → 调大，或把 `autoOcr` 改成 `smart`，或关掉对应的例外开关。

本机 10 张 1280×900 样本的实测（`auto` 默认参数下的落点，数字由真实引擎跑出）：

| 样本 | 字符 | 行 | 置信 | 空白占比 | 默认判定 | 期望 |
|---|---|---|---|---|---|---|
| 整页数学题（10+ 题） | 623 | 27 | 0.955 | 34% | 换文字 | 换文字 ✅ |
| 纯文字题页（对照组） | 749 | 24 | 0.971 | 28% | 换文字 | 换文字 ✅ |
| 一屏代码 | 394 | 23 | 0.958 | 53% | 原图（代码） | 原图 ✅ |
| 几何题页（带三角形/圆） | 302 | 32 | 0.941 | 67% | 原图（含图） | 原图 ✅ |
| 化学/统计题页（带图表） | 366 | 33 | 0.974 | 61% | 原图（含图） | 原图 ✅ |
| 表格题页 | 312 | 55 | 0.995 | 64% | 原图（含表） | 原图 ✅ |
| 长条聊天 | 151 | 22 | 0.995 | 72% | 原图 | 原图 ✅ |
| 设置界面 | 80 | 22 | 0.997 | 84% | 原图 | 原图 ✅ |
| 单道题 | 77 | 5 | 0.912 | 54% | 原图 | 原图 ✅ |
| 大标题图 | 12 | 1 | 1.000 | 0% | 原图 | 原图 ✅ |

样本与原始数据在 `D:\开发\ocr-bench\`（`make-images.ps1` / `metrics.json` / `report.md`）和 `D:\开发\ocr-bench\figures\`（带图样本）。

`coverage` 只作诊断，不参与判定：照片拍试卷时纸张只占画面一部分，用它当门槛会把该 OCR 的图误判成「看画面」；而大标题图的 coverage 反而很高。

平均置信度低于 0.85 时，注入的文字块会多一句「平均识别置信度偏低，数字/公式可能有误」，让模型对这些数字更谨慎（模糊照片、手写常见）。

- `smart` / `auto` / `decide` 判定的是**当前这次请求所选模型**（`agent/pre-step` 的 `modelSelection`）。能看图的结论来自准入检查时对 `llm.resolveModelInfo` 的真实解析，按 `provider/model` 缓存；只有没记录过的模型才补一次解析，解析失败按纯文本处理（宁可多转一次文字，也不要让端点报错）。
- 纯文本模型也能收图：除 `off` 外，插件会给 `llm.resolveModelInfo` 声明的 `inputModalities` 补上 `image` 放行准入，再把图片块改写掉，模型实际收到的仍然是文字。
- 代价：换成文字后模型看不到版面、公式与图表这类**视觉信息**。要它看图就选 `auto`（只转真正的整页文档）、`smart`，或 `decide`（让模型逐图自己挑）。
- 单条消息最多自动识别 `autoOcrMaxImages` 张，每张最多 `autoOcrMaxChars` 字符，超出的图替换成占位文字；模型能看图时超出的图照原样发送。

```yaml
- id: ocr-light
  config:
    autoOcr: auto          # always | auto | smart | decide | off
    autoOcrDenseChars: 300 # auto 模式：判「文字很密」的字符数
    autoOcrDenseLines: 10  # auto 模式：判「文字很密」的行数
    autoOcrDetectCode: true    # auto 模式：代码截图留原图
    autoOcrDetectFigures: true # auto 模式：带图形/表格的页留原图
    autoOcrJudgeMaxTokens: 800  # decide 模式：判定调用最多生成多少 token（含思考）
    autoOcrJudgeEffort: ""      # decide 模式：留空 = 按模型声明的档位自动选最低档
    autoOcrJudgeTimeoutMs: 45000 # decide 模式：单图判定超时（毫秒），超时回落 auto 规则
    autoOcrMaxImages: 8
    autoOcrMaxChars: 12000
```

## 为什么放在子进程里

light-ocr 的原生 onnxruntime 扩展在 **Electron 进程里会直接崩掉**（实测 Electron 44.7 / Node 24：`engine ready` 之后整个进程退出，无 JS 异常）。DSH 宿主是 Electron，所以本插件把引擎放进独立 worker（`worker.mjs`），用 DSH 自带的 `node.exe` 运行：

- 原生崩溃只死 worker，不会拖垮 Harness；
- worker 常驻并复用已加载的模型，第二次起免去约 2 秒的模型加载；
- worker 空闲 10 分钟后自动退出，释放内存。

## 实测性能（i5-13500H，16 核，无独显）

| 输入 | 耗时 | 说明 |
|---|---|---|
| 1280×800 中文截图（26 行、含表格和数字） | **0.67 s**（worker 预热后） | 冷启动约 2.2 s |
| 2 页扫描 PDF（A4，含表格） | **1.8 s**（约 0.9 s/页） | dpi 150 |
| 同上，走一次性 CLI 进程 | 5.4 s | 说明常驻 worker 省掉了每次的加载成本 |

同一张图的质量对比（数字必须逐字对）：

| 引擎 | 结果 |
|---|---|
| **light-ocr** | `21,966.53`、`15,366.00`、`2,345.67` 全部正确；标题/单号/邮箱/错误码均正确 |
| RapidOCR 1.4.4（PP-OCRv4） | 中文基本正确，但漏了 `对象存储 1` 一行，部分数字行缺失 |
| Windows 原生 OCR | 2.8 s 仍大量错字：`客户又寸账单`、`1 NV 一 2026`、`乙34&67`（不推荐做中文主力） |

> 手写、公式、复杂表格不是传统 OCR 的强项；这类需要 VLM，CPU 上会很慢。日常截图/合同/票据/扫描件，PP-OCRv6 足够。

## 安装

从工坊市场或 npm 安装（推荐，会自动改 profile 并挂上条目）：

```bash
dsh plugin --profile desktop add dsh-ocr-light
```

本机是 link 安装（插件目录 `D:\plugins\dsh-ocr-light`）。桌面版 profile 被 Electron 独占时 `dsh plugin` 会拒绝，那时按下面手工装（等同市场内部做的事）：

```powershell
# 1) 装插件自己的依赖（light-ocr ~30 MB 模型 + 平台二进制；pnp 装一次即可）
cd D:\plugins\dsh-ocr-light
pnpm install

# 2) profile/package.json 里加依赖
#    "dsh-ocr-light": "link:D:/plugins/dsh-ocr-light"

# 3) profile/package.json 的 dsh.profile.bundles 里加 "dsh-ocr-light"

# 4) 在 profile 目录跑一次安装，把 link 挂上
pnpm install --dir "D:\迁移自C盘\第四批\dsh\profiles\desktop"

# 5) 重启 DSH（host 插件在启动时装载）
```

重启后新会话的工具列表里会出现 `ocr_image` / `ocr_pdf` / `ocr_status`。

用法示例：

> 帮我 OCR `D:/截图/报错.png`
> 把这个 PDF 第 1-3 页转成文字：`D:/合同/扫描件.pdf`

## 配置

`cordis.patch.yml` 里已有默认值，可在 profile 的 `cordis.patch.yml` 覆盖：

```yaml
- id: ocr-light
  config:
    provider: auto      # auto | cpu | webgpu
    dpi: 150            # PDF 渲染 DPI
    maxChars: 60000     # 单次返回字符上限
    maxPages: 50        # 单次 PDF 页数上限
    timeoutMs: 120000
    idleTimeoutMs: 600000
    nodeBin: ""         # 留空自动找 DSH 自带 node.exe
    autoOcr: auto       # always | auto | smart | decide | off（粘贴图是否自动换成文字）
    autoOcrDenseChars: 300  # auto 模式：判「文字很密」的字符数
    autoOcrDenseLines: 10   # auto 模式：判「文字很密」的行数
    autoOcrDetectCode: true    # auto 模式：代码截图留原图
    autoOcrDetectFigures: true # auto 模式：带图形/表格的页留原图
    autoOcrJudgeMaxTokens: 800  # decide 模式：判定调用最多生成多少 token（含思考）
    autoOcrJudgeEffort: ""      # decide 模式：留空 = 按模型声明的档位自动选最低档
    autoOcrJudgeTimeoutMs: 45000 # decide 模式：单图判定超时（毫秒），超时回落 auto 规则
    warmup: false       # 插件加载时先拉起 worker（第一张图不用等模型加载）
    autoOcrMaxImages: 8
    autoOcrMaxChars: 12000
```

## 故障排查

先调 `ocr_status`：

- **worker 一直 starting / 无法启动 Node**：把 `nodeBin` 指到一个可用的 `node.exe`（必须是普通 Node 22+，不能是 Electron）。
- **`smart` 下图片还是被转成了文字**：调 `ocr_status` 看「已知模型能力」那一行——它列出每个路由实际声明的能力；显示「纯文本」就是这个模型的适配器没声明 `image`，换一个视觉模型即可。
- **`auto` 下题目图没被转文字**：说明识别出的字太少（图太糊、字号太小，或不是整页文档），调小 `autoOcrDenseChars` / `autoOcrDenseLines`；反过来，普通截图被误转了就调大。
- **`auto` 下普通截图被转成了文字**：同上，把两个阈值调大（比如 600 / 16）。
- **`decide` 下判定不对 / 总是「兜底」**：调 `ocr_status` 看「判定」与「最近判定」两行——来源为兜底说明判定调用失败、超时或没解析出 route，调大 `autoOcrJudgeTimeoutMs` / `autoOcrJudgeMaxTokens` 或用 `autoOcrJudgeEffort` 指定档位；只是路线选得不合意，把 `autoOcr` 切回 `auto` 或 `smart`。
- **OCR 超时**：页数多时用 `pages` 分段，或调大 `timeoutMs`。
- **WebGPU 报错**：`provider: cpu`。
- **BMP / TIFF / WebP / GIF 识别不了**：引擎只解 PNG/JPEG，工具会直接告诉你去另存为 PNG（不会抛引擎原文）。
- **第一张图等很久**：冷启动要加载模型，约 2 秒。设 `warmup: true` 让插件加载时就把 worker 拉起来，第一张图直接可用（代价是常驻一个 Node 进程，空闲到 `idleTimeoutMs` 才退出）。

## 许可

MIT。OCR 引擎 [light-ocr](https://github.com/arcships/light-ocr) 为 Apache-2.0。
