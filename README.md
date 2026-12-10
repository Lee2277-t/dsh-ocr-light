# dsh-ocr-light

给 DeepSeek Harness 的**本地离线 OCR**：截图、照片、扫描 PDF 直接转文字，**不花额度、不联网、不走视觉模型**。

引擎是 [light-ocr](https://github.com/arcships/light-ocr)（667★，Apache-2.0）：PP-OCRv6 Small + ONNX Runtime，自带模型与 PDF 渲染，npm 一次装好、无需再下载。

## 三个工具

| 工具 | 用途 |
|---|---|
| `ocr_image` | 识别 PNG / JPEG / BMP / TIFF / WebP 里的文字 |
| `ocr_pdf` | PDF 逐页转文字，支持 `pages: "1-3,5"`、`dpi` |
| `ocr_status` | 查看引擎版本、worker 状态、实际使用的 Node |

## 粘贴图自动 OCR（默认开启）

聊天里粘贴/拖入的图片，在**发给模型之前**就会被本地 OCR 换成文字（`[图片 N 的 OCR 文字…]` 文本块），原图不上 wire、不产生图片 token。历史消息重新投影时按附件 ID 命中缓存，不会重复识别。

- 纯文本模型也能收图：插件会给 `llm.resolveModelInfo` 声明的 `inputModalities` 补上 `image` 放行准入，紧接着把图片块改写掉，模型实际收到的仍然是文字。
- 代价：模型看不到版面、图表、颜色这类**视觉信息**。需要模型看图（设计稿、图表、截图对比）时，把 `autoOcr` 设成 `off`。
- 单条消息最多自动识别 `autoOcrMaxImages` 张，每张最多 `autoOcrMaxChars` 字符，超出的图替换成占位文字。

```yaml
- id: ocr-light
  config:
    autoOcr: always        # always | off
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

```bash
dsh plugin --profile desktop add github:Lee2277-t/dsh-ocr-light
```

桌面版 profile 被 Electron 独占时，`dsh plugin` 命令会拒绝，插件目录是 `D:\dsh-plugins\dsh-ocr-light`（link 安装），按下面手工装（等同市场内部做的事）：

```powershell
# 1) 装插件自己的依赖（light-ocr ~30 MB 模型 + 平台二进制；pnp 装一次即可）
cd D:\dsh-plugins\dsh-ocr-light
pnpm install

# 2) profile/package.json 里加依赖
#    "dsh-ocr-light": "link:D:/plugins/dsh-ocr-light"

# 3) profile/package.json 的 dsh.profile.bundles 里加 "dsh-ocr-light"

# 4) 在 profile 目录跑一次安装，把 link 挂上
pnpm install --dir "%USERPROFILE%\AppData\Roaming\dsh\profiles\desktop"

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
    autoOcr: always     # always | off（粘贴图是否自动换成文字）
    autoOcrMaxImages: 8
    autoOcrMaxChars: 12000
```

## 故障排查

先调 `ocr_status`：

- **worker 一直 starting / 无法启动 Node**：把 `nodeBin` 指到一个可用的 `node.exe`（必须是普通 Node 22+，不能是 Electron）。
- **OCR 超时**：页数多时用 `pages` 分段，或调大 `timeoutMs`。
- **WebGPU 报错**：`provider: cpu`。
- **WebP/GIF 识别不了**：light-ocr 只接受 PNG/JPEG/PDF，先转成 PNG。

## 许可

MIT。OCR 引擎 [light-ocr](https://github.com/arcships/light-ocr) 为 Apache-2.0。
