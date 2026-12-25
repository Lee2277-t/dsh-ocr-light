# dsh-ocr-light

Local **offline OCR** for **all AI harnesses** (via universal stdio MCP server `bin/mcp-server.mjs`) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): turn screenshots, photos, and scanned PDFs into text with **zero API cost, zero network calls, and no vision model required**.

Powered by [light-ocr](https://github.com/arcships/light-ocr) (Apache-2.0, PP-OCRv6 Small + ONNX Runtime). Models and PDF rendering are bundled via npm.

![dsh-ocr-light workflow and benchmark](assets/demo.svg)

[中文完整文档](README.md)

## Tools

| Tool | Purpose |
| --- | --- |
| `ocr_image` | Extract text from PNG / JPEG images (non-supported formats give a clear hint to save as PNG) |
| `ocr_pdf` | Extract text page-by-page from PDFs (`pages: "1-3,5"`, configurable `dpi`) |
| `ocr_status` | Inspect plugin/engine versions, worker state, resolved Node binary, and recent routing verdicts |

## Automatic OCR Modes (`autoOcr`)

- **`always`** (default): Replace every pasted image with OCR text — saves image tokens on text-only models.
- **`auto`**: On vision models, convert dense text documents (`≥300` non-space chars and `≥10` lines) while keeping code screenshots (`≥30%` code-like lines) and pages with figures/tables (`holeRatio > 0.45`) as raw images.
- **`smart`**: Keep raw images when the selected model supports vision; fall back to OCR on text-only models.
- **`decide`**: Send the image + local OCR stats to the current vision model to pick `vision`, `ocr`, or `both` per image (cached per attachment + model; falls back to `auto` on timeout/failure).
- **`off`**: Pass images through untouched.

## Why an Isolated Worker?

`light-ocr`'s native ONNX Runtime addon crashes Electron directly (observed on Electron 44.7 / Node 24). Running `worker.mjs` under plain `node.exe` isolates native faults, keeps the model warm across calls (~**0.67s** warm vs **2.2s** cold, **1.8s** for a 2-page PDF vs **5.4s** via one-shot CLI), and exits automatically after 10 minutes idle.

## Universal MCP Server (Antigravity / Claude Code / Codex / Cursor / OpenCode / DSH)

Spawns `worker.mjs` lazily on the first OCR call so `ocr_status` responds instantly without preloading ONNX:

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

## DSH Plugin Install

```bash
dsh plugin --profile desktop add dsh-ocr-light
```

## Benchmark Snapshot (i5-13500H, CPU only)

- 1280×800 Chinese table screenshot (26 lines): **0.67s** warm, all amounts (`21,966.53`, `15,366.00`, `2,345.67`) exact.
- 10/10 routing test samples matched expected `auto` verdicts (dense text, math, code, geometry, charts, tables, chat, settings UI).

## License

MIT. Underlying OCR engine `light-ocr` is Apache-2.0.
