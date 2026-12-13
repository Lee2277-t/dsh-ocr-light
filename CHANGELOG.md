# Changelog

本插件的版本历史。每个已发布版本在这里有一段，安装前可以照着看行为变没变。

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
