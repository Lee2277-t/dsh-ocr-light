# Changelog

本插件的版本历史。每个已发布版本在这里有一段，安装前可以照着看行为变没变。

## 0.5.0

新增全宿主通用 stdio MCP 服务（`bin/mcp-server.mjs` + `server.json`）：

- **零依赖 MCP 入口**：支持 Antigravity、Claude Code、Codex、Cursor、OpenCode、Windsurf、Cline 与 DSH，同时兼容 NDJSON 与 `Content-Length` 帧格式。
- **按需拉起 worker**：暴露 `ocr_image` / `ocr_pdf` / `ocr_status`，仅在首次调用识别工具时才启动 `worker.mjs`，无 ONNX 环境也能秒回 `ocr_status`。
- **保持原有包名与 DSH 插件行为**：仓库与 npm 包名维持 `dsh-ocr-light` 不变。

## 0.4.0

自动 OCR 多一档「模型判定」：让当前会话模型自己决定每张图送原图、OCR 文字还是两者都给。

- **新增 `autoOcr: decide`**：模型能看图时，先做本地 OCR 拿统计，再调用**当前会话模型**逐图判定：`vision` 送原图、`ocr` 换成 OCR 文字、`both` 原图与 OCR 文字一起送（文字块会注明「同条消息附原图，版面/图形以原图为准」）。
- **只在判定模型能看图时启用**：适配器声明了 `image` 才判定；纯文本模型不判定，一律换文字。
- **判定只依据原图与 OCR 统计**：统计含字符数、行数、置信度、文字框覆盖率、空白占比、代码特征和 OCR 文本片段，不看用户本次问题；系统提示只允许输出 `{"route":"ocr|vision|both","reason":"..."}`。
- **判定失败回落 `auto` 启发式**：调用失败、超时、无法解析 route 时按 `auto` 规则兜底（密文字页换文字，代码截图/带图形页留原图）；失败或超时不会导致消息发不出去（判定在发消息前串行等待，最坏约为图片数 × 单图超时）；本地预识别失败也按原图发送。
- **判定请求带会话 ID**：判定用当前会话 ID 满足 `x-opencode-session` 这类路由要求（OpenCode Go 缺它时会返回 `400 MissingSessionID`）；请求不含会话历史或用户本次问题。
- **新增三个配置**：`autoOcrJudgeMaxTokens`（默认 800，含思考）、`autoOcrJudgeEffort`（默认空 = 按模型声明的档位自动选最低档）、`autoOcrJudgeTimeoutMs`（默认 45000 毫秒）。
- **判定缓存**：结果按「附件 + provider + model」缓存（最多 200 条）；成功结果按当前插件生命周期复用，失败/超时的兜底结果也缓存 5 分钟，避免历史图片每轮重新判定；5 分钟后同一张图再次出现会重试，换模型会重新判。
- **可观测**：`ocr_status` 在 `decide` 模式下多显示判定配置（effort / maxTokens / 超时）与「最近判定」（route 目标、来源 模型判定/缓存/兜底、reason、失败原因、judge 模型与耗时）。
- **默认值不变**：仍是 `always`，旧配置升级后行为保持一致。

## 0.3.0

自动 OCR 从「全转」变成「按模型 / 按内容」，并补上判断依据。

- **新增 `autoOcr: auto`**：模型自己能看图时，只有「文字很密」的整页文档（题目、合同、扫描件）才换成文字，其余原图直发；纯文本模型一律换文字。
- **新增 `autoOcr: smart`**：模型能看图就永远原图直发，纯文本模型才换文字。
- **`always` / `off` 语义不变**，旧配置升级后行为保持一致（默认值仍是 `always`）。
- **代码截图例外**（`autoOcrDetectCode`，默认开）：按行形状判断是不是源码，是就留原图——OCR 会混入行号、丢花括号，看图比读拆坏的代码准。
- **带图形的页例外**（`autoOcrDetectFigures`，默认开）：几何图、图表、表格在 OCR 文字里会整块消失。worker 用 32×32 网格统计文字包围盒内的空白占比，纯文字题页 0.28～0.34、带图/表题页 0.61～0.72，取 0.45 分界，超过就留原图。
- **判定阈值可调**：`autoOcrDenseChars`（默认 300）与 `autoOcrDenseLines`（默认 10），两个都满足才算密。
- **worker 回传版面指标**：`characters`、`meanConfidence`、`coverage`（文字行外框面积 ÷ 全图面积）、`textBBoxRatio`、`maxGapRatio`、`holeRatio`、原图宽高；`ocr_image` 也返回置信度与覆盖率。
- **判定可观测**：`ocr_status` 多出「已知模型能力」和「最近判定」两行（含置信度、空白占比、耗时），并显示插件版本。
- **格式错误说人话**：引擎只解 PNG/JPEG，`ocr_image` 遇到 BMP/TIFF/WebP/GIF 会直接提示「另存为 PNG」，不再抛 `Input is not a supported JPEG or PNG image`；自动 OCR 路径同样换成可读原因。
- **可选预热**：`warmup: true` 让插件加载时先把 worker 拉起来，省掉第一张图的约 2 秒模型加载（默认关）。
- **发布就绪**：包内校验补了 `repository` / `author` / `npm test` / CHANGELOG 齐备的测试。
- **低置信度提示**：平均置信度低于 0.85 时，注入的 OCR 文字会注明数字/公式可能有误。
- 预识别失败的图不再写成「OCR 失败」占位，而是按原图发送（`auto` 模式）。
- 打包元数据补全：`repository` / `author` / `homepage` / `bugs`、`npm test`、本文件。

## 0.2.0

- 三个工具：`ocr_image`、`ocr_pdf`（逐页、支持页码范围）、`ocr_status`。
- 粘贴图自动 OCR：`autoOcr: always | off`，在请求前把图片块换成 OCR 文字，并桥接 `inputModalities` 让纯文本模型也能收图。
- OCR 引擎跑在独立 Node 子进程里：Electron 宿主里原生 onnxruntime 会崩，隔离后崩溃只死 worker。
