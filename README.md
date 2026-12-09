# Vixel Studio

A local, live-streaming studio for [Baidu Unlimited-SVG](https://github.com/baidu/Unlimited-SVG):
drop an image and watch a 3.34B-parameter model draw it as an editable SVG, token by
token. Everything runs on your Mac — no account, no upload, no cloud round-trip.

<img src="docs/assets/studio.jpg" alt="Vixel Studio tracing an image into an SVG" width="100%">

> Status: pre-1.0. The studio is a small FastAPI app with a plain HTML/CSS/JS client.
> Real generation needs Apple Silicon (MLX) and a local checkpoint; the demo path needs
> neither.

## Why

- **Live, not batch.** The model output is scanned as it streams into DOM operations, so
  paths and fills appear while the image is still being drawn. You can cancel at any token.
- **Local.** The server binds `127.0.0.1`, the weights live in `models/`, and the web
  client makes no external requests. Nothing leaves the machine.
- **Editable output.** The result is SVG: open it in Figma, Illustrator, Inkscape, or a
  text editor. The studio also keeps the source PNG and the raw token trace.
- **Reproducible.** A recorded trace runs the whole pipeline in demo mode, and
  `tools/parity.py` checks greedy token-level parity after a re-conversion.

## Quick start

```bash
uv sync --extra dev

uv run vixel demo       # bundled trace, no weights, no MLX
uv run vixel serve      # real model; needs weights + the mlx extra
```

`vixel demo` opens the UI in demo mode. `vixel serve` prints the URL (pass `--open` to
launch a browser) and uses the MLX backend; if the model is missing it reports
`model_unavailable` and tells you how to fetch it. For real generation also install MLX:

```bash
uv sync --extra dev --extra mlx
uv run vixel doctor     # check Python, MLX, model dirs, port, demo trace
```

You can also double-click **`run.command`** in Finder (or run `./run.command`). It starts
`vixel serve --open` on `$VIXEL_PORT` (default `8765`) and appends console output to
`artifacts/server.log`.

## Getting the model

Weights are **not** in the repo (`models/`, `library/`, and `artifacts/` are gitignored).
There are three supported paths.

### Option A — fetch the community 8-bit conversion (fast path)

```bash
uv run vixel fetch-model
# or: .venv/bin/python tools/fetch_model.py
#      .venv/bin/python tools/fetch_model.py --repo Xylolabs/Unlimited-SVG-MLX-8bit \
#          --dir models/Unlimited-SVG-8bit --revision <commit>
```

This downloads `Xylolabs/Unlimited-SVG-MLX-8bit` into `models/Unlimited-SVG-8bit`
(config/tokenizer JSON + safetensors only), verifies `config.json` and the weights, and
prints the next command. Use `--dry-run` to see the plan without touching the network.
Pinning `--revision` is recommended once you have a known-good conversion.

### Option B — convert the upstream checkpoint yourself (reproducible path)

```bash
uv sync --extra dev --extra mlx
.venv/bin/python tools/convert_model.py --dry-run
.venv/bin/python tools/convert_model.py                 # 8-bit, group size 64
.venv/bin/python tools/convert_model.py --bf16          # bf16 (alias for --dtype bfloat16)
.venv/bin/python tools/convert_model.py --dtype float16 # fp16 (experimental)
.venv/bin/python tools/convert_model.py --dtype float32 # fp32 (diagnostics)
```

The converter snapshots `baidu/Unlimited-SVG`, copies it to `models/_convert/patched`,
backs up and patches `config.json` (sets `model_type` to `"deepseekocr"`, sets
`architectures` to `["DeepseekOCRForCausalLM"]`, and drops the custom `auto_map`), then
forces `processor_class` to `DeepseekOCRProcessor` in both `tokenizer_config.json` and
`processor_config.json` while keeping the 2048/no-crop preprocessing values (the model
input size; the generated SVG is 1024²). It prints every change, runs `mlx_vlm.convert`,
verifies the config and processor sidecars, and writes `models/manifest.json` with the
size and sha256 of the largest safetensors file.
Without the processor patch, `mlx_vlm.load` fails with "Unrecognized processing class".
On success it also writes
`<out>/.vixel-model.json`, which marks the directory as `source: "converted"` in the model
list. Default output directories are `models/Unlimited-SVG-8bit` (8-bit),
`models/Unlimited-SVG-bf16` (`--bf16`/`--dtype bfloat16`),
`models/Unlimited-SVG-fp16` (`--dtype float16`), and `models/Unlimited-SVG-fp32`
(`--dtype float32`). The config patch is a compatibility bet: verify the result with
`tools/parity.py` and `uv run vixel selftest` before trusting it.

**8-bit vs bf16.** The 8-bit build is about 3.7 GB of weights, loads faster, and is the
default. bf16 is roughly twice the size and the closest to upstream. On this MoE, bf16
may be closer in speed to 8-bit than the size difference suggests: decode is dominated by
weight reads through a small active path, and the 129k-token `lm_head`, not by raw FLOPs.
For quality-sensitive work, A/B the two on your own images rather than assuming bf16 is
always better (see [docs/MODEL.md](docs/MODEL.md)). In acceptance testing at the same
temperature and token cap, bf16 showed no clear quality advantage over 8-bit; bit width is
not a quality guarantee.

### Build a 16-bit model in the app

Once the studio is running, open **Models** in the top bar → **Convert**, then choose
`bf16` (recommended) or `fp16` (experimental). The app runs `tools/convert_model.py` in
the background and streams the phase and console output into the dialog. It downloads the
~6.7 GB upstream checkpoint and needs room for the working copy plus the converted
output, so budget disk accordingly. Generation is paused while the conversion runs and
resumes when it finishes; the new checkpoint then appears in the model list — choose
**Use** to switch to it.

![Converting an fp16 checkpoint in the Models dialog](docs/assets/models.jpg)

`bf16` is the faithful 16-bit reference and the mode to use for quality comparisons.
`fp16` is experimental: it has the same ~6.7 GB weight footprint but a narrower exponent
range. It converted, loaded and decoded correctly here (109 tok/s, well-formed SVG), but
A/B it against `bf16` on your own fixtures before trusting it.

Cancelled or failed conversions are cleaned up automatically: the partial output, the
converter marker and the ~6.7 GB working copy are removed, and the next startup kills an
orphaned converter and sweeps any abandoned run. The Models dialog also has a **Leftovers**
section with an optional *also remove the cached download* switch for a manual sweep.

Measured on this M1 Max: **8-bit ~160 tok/s / 5.7 GB peak, bf16 ~113 tok/s / 8.3 GB,
fp16 ~109 tok/s / 8.3 GB**. Switching checkpoints is live (no server restart) and takes
about 1.5 s; the vision-embedding cache is namespaced per checkpoint so the variants never
mix embeddings. Both modes use the same config/processor
compatibility patches as the CLI path, so verify with `tools/parity.py`.

Start the studio against a specific checkpoint:

```bash
VIXEL_MODEL_DIR=models/Unlimited-SVG-bf16 uv run vixel serve
```

## Using the studio

1. Run `uv run vixel serve` (or demo) and open the printed URL.
2. Drop, paste, or choose an image — PNG, JPEG, WebP, GIF, BMP, TIFF, HEIC/HEIF
   (iPhone photos), or AVIF. `/api/preview` decodes it server-side (including HEIC and
   AVIF, which Chromium cannot read) and returns a small preview, the real dimensions, and
   an alpha flag. HEIC and AVIF are supported end-to-end: the trace path uses the same
   server decoder. For tracing, the upload is EXIF-transposed, alpha-flattened onto white,
   padded to 2048×2048 on gray `(127,127,127)`, and never cropped. That 2048² image is the
   **model input**; the SVG the model emits is 1024² (see [Model facts](#model-facts-and-license)).
   Transparent inputs therefore produce exports with an opaque white background, and the UI
   says so beside the source.
3. Pick a temperature. Charts and diagrams work best near greedy (`0`–`0.3`); photos
   often need `0.5`–`0.8` to break repetition loops. Max tokens offers presets from 1,000
   to 30,000 (including 1,000, 1,500, 2,000, 2,500, and 6,000) plus a **Custom** value
   clamped to 256–30,000; the studio's default request cap is 20,000
   (`Settings.max_tokens`). The budget is a ceiling, not a target — EOS can finish much
   earlier. Short trial runs (1,000–2,500 tokens) are a cheap way to check composition
   before spending a full budget.
4. Watch the SVG stream in; when it finishes the studio repairs and validates it, then
   offers **Download SVG**, **Download PNG**, and **Copy SVG**. "Valid SVG" means
   well-formed XML, not that the drawing faithfully matches the source. If generation
   stopped before `</svg>`, the partial output is kept, marked TRUNCATED/PARTIAL, and
   stays downloadable. Cancel any time.
5. Past jobs appear in the library strip and can be reopened or deleted. Each job stores
   `svg.svg`, `source.png`, `meta.json` (including `model` and `truncated`), and
   `trace.jsonl` under `library/<id>/`.

The prompt is fixed (`<image> SVG:`); there is no text conditioning. One job runs at a
time so the GPU is never split. The first token can take several seconds while the vision
encoder runs; after that this M1 Max/8-bit build decodes at ~160 tokens/s (measured).

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `VIXEL_HOST` | `127.0.0.1` | Bind address. Keep it on localhost unless you mean to expose it. |
| `VIXEL_PORT` | `8765` | HTTP port (`run.command` respects it too). |
| `VIXEL_BACKEND` | `auto` | `auto`, `mlx`, or `fake`. Demo mode forces `fake`. |
| `VIXEL_MODEL_DIR` | `<repo>/models` | Checkpoint parent; the loader finds the first child with `config.json` + safetensors. |
| `VIXEL_LIBRARY_DIR` | `<repo>/library` | Saved jobs. |
| `VIXEL_DEMO_RATE` | `420` | Demo replay chunks per second. |
| `VIXEL_MAX_UPLOAD_MB` | `30` | Upload cap before Pillow validation. |

## API

The HTTP edge is small on purpose. Job results stream over **SSE carried by a POST**, so
the upload, parameters, and event stream are one request and the server never needs a
job-creation round-trip.

| Method | Path | Returns |
|---|---|---|
| `GET` | `/` | `web/index.html` (`Cache-Control: no-store`) |
| `GET` | `/static/{path}` | Web assets |
| `GET` | `/api/health` | `{ok, version, backend, real, model:{state,id,detail,name,dtype,bits,path}, busy, job, library_count, uptime}` |
| `POST` | `/api/preview` | JSON `{ok,width,height,alpha,preview}`; `preview` is a `data:image/png;base64,…` thumbnail with a ≤900 px long edge. Server-side decode (HEIC/HEIF/AVIF included); starts no job and does not touch the model. |
| `POST` | `/api/jobs` | **SSE stream**; multipart `image` file + `temperature`, `max_tokens`, `seed`, `demo` |
| `POST` | `/api/jobs/{id}/cancel` | `{ok}` or 404 |
| `GET` | `/api/jobs/{id}` | Job snapshot or 404 |
| `GET` | `/api/library` | `{items:[{id,created,backend,model,truncated,tokens,valid,source,svg,duration}]}` |
| `GET` | `/api/library/{id}/svg` | `image/svg+xml` |
| `GET` | `/api/library/{id}/source` | `image/png` |
| `DELETE` | `/api/library/{id}` | `{ok}` |

Errors: busy → `409 {"code":"busy"}`; model not ready outside demo → `503
{"code":"model_unavailable"}`. `/api/preview` reuses the upload errors: `400
invalid_image`, `413 image_too_large`, `415 unsupported_format`; it never starts a job.
Event types are `job`, `state`, `ops`, `progress`, `warning`, `code`, `done`, `error`, and
`cancelled`; `job` and `done` carry `model` (`name`, `dtype`, `bits`, `path`), and `done`
also carries `truncated`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the envelope
and op vocabulary.

```bash
curl -N http://127.0.0.1:8765/api/jobs \
  -F image=@chart.png -F temperature=0 -F max_tokens=20000
```

## Architecture

One process, one event loop, one worker thread. The worker runs the backend, feeds the
streaming scanner, batches ops at ~30 Hz, and pushes SSE events through
`loop.call_soon_threadsafe`; the FastAPI route just drains an `asyncio.Queue`. The scanner
is the sanitizer: it only emits allowlisted elements/attributes and never emits broken
DOM operations, so the client can apply ops directly. At EOF the raw text is repaired and
validated separately before it is saved. Truncation is tracked as its own fact: the
repaired document can be well-formed XML (`valid=true`) and still be incomplete.

The client uses native ES modules, no framework and no build step. It batches ops into
`requestAnimationFrame` and coalesces repeated `grow` updates on the same path.

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · model/preprocessing details:
[docs/MODEL.md](docs/MODEL.md).

## Troubleshooting

| Symptom | What to do |
|---|---|
| **`model_unavailable` / no MLX** | `uv sync --extra dev --extra mlx`; confirm you are on Apple Silicon. `uv run vixel doctor` prints whether `mlx`/`mlx_vlm` import. Demo mode works without them. |
| **No weights** | `uv run vixel fetch-model`, then `uv run vixel serve`. Check `VIXEL_MODEL_DIR` if the checkpoint lives elsewhere. `doctor` lists checkpoints it can see. |
| **Port already in use** | `uv run vixel serve --port 8766`, or set `VIXEL_PORT=8766`. `run.command` uses the same variable. If another Vixel is already on the port, the CLI offers to open it instead. |
| **Slow first token** | Expected: 1024 vision tokens take ~3–4 s to encode before the first text token, plus model load. Subsequent tokens stream at roughly 160 tok/s decode on this M1 Max/8-bit build (measured). The UI shows `encoding`/`prefill` phases. |
| **Vision tokens != 1024** | The backend records a warning and `tools/parity.py` prints the observed count. The conversion or preprocessing does not match the expected vision prefix. Re-run parity, inspect the conversion/config, and do not trust that output. |
| **Loops or repetition** | Raise temperature for photos (0.5–0.8); keep charts near 0–0.3. Lower `max_tokens` if a run is going in circles and cancel it. |
| **Truncated or partial SVG** | Truncation is not a validation failure: the partial document is auto-closed, kept, marked TRUNCATED/PARTIAL, and stays downloadable. It means the model stopped before `</svg>` — often the 30,000-token ceiling or a repetition loop. Try a lower temperature, a larger max-token budget, or a simpler image. If `valid=false` instead, the XML or geometry itself failed validation. |
| **Transparent input exports white** | By design: alpha is flattened onto white before tracing, so the model sees a normal RGB canvas and every export has an opaque white background. The UI shows a note when the source has transparency; there is no transparent export. |
| **Disk filling after a cancelled conversion** | The app removes partial output and the working copy automatically on cancel/error and at the next start; use **Models → Leftovers → Clean up** (optionally including the cached ~6.7 GB download) if anything remains. |
| **HEIC/HEIF/AVIF upload rejected** | These formats ship with the app (`pillow-heif` is a core dependency) and are supported end-to-end: `/api/preview` decodes them server-side because Chromium cannot, and the trace path uses the same decoder. If one is rejected, re-run `uv sync --extra dev`, check the file is not truncated or over the upload cap, and convert to PNG/JPEG as a fallback. |
| **Busy (409)** | One job at a time by design. Wait for the current job to finish or cancel it. |

## Model facts and license

Baidu **Unlimited-SVG** is an image-to-SVG MoE model based on
DeepSeek-OCR/DeepSeek-V2. The numbers used throughout this repo:

| | |
|---|---|
| Parameters | 3,336,106,240 (~3.34B), bf16 checkpoint |
| Layers / hidden | 12 / 1280 |
| Attention heads | 10 |
| Routed experts | 64, top-6 per token + 2 shared |
| Vocabulary | 129,280 |
| Context | 32,768 tokens |
| Vision tokens | 1024 per image |
| Model input canvas | 2048×2048 RGB, letterboxed, no crop |
| SVG output coordinates | 1024×1024 (`viewBox="0 0 1024 1024"`) |
| Prompt | exactly `<image> SVG:` |
| Max new tokens | 30,000 |
| Upstream release | 2026-12-01 |
| License | **MIT** — commercial use is permitted; keep the copyright/license notice with redistributed weights |

The two resolutions do different jobs. The 2048×2048 canvas is what the vision encoder
sees (it becomes 1,024 vision tokens); the model writes SVG coordinates on a 1024×1024
grid and its root element carries `viewBox="0 0 1024 1024"`. Vixel does not shrink the
upload to 1024 or upscale the SVG to 2048; 2048² is an input size, not an SVG export size.
The optional PNG download is a client-side raster of the 1024² SVG on a paper background.

The app records these facts in [manifest.json](manifest.json). `files` is empty there by
design: checksums belong to a specific download, so they are written by
`tools/convert_model.py` to `models/manifest.json` (gitignored), never invented here.

## Credits

- **Baidu ERNIE / Unlimited-SVG team** for the model, code, and MIT-licensed release.
  Unlimited-SVG builds on **DeepSeek-OCR / DeepSeek-V2**; see the upstream repo for the
  full lineage and citation.
- **mlx-vlm** (Blaizzy and contributors) and **Apple MLX** for local inference and the
  conversion tooling.
- **Xylolabs** for the community `Unlimited-SVG-MLX-8bit` conversion used by the default
  fetch path.
- The upstream commit is deliberately **unpinned** in this repo until a conversion is
  recorded with `--revision`; pass a commit to `tools/convert_model.py` if you need a
  byte-for-byte reproducible build.

## Development

```bash
.venv/bin/python -m pytest -q          # core tests; no network, no weights
.venv/bin/ruff check src tests tools   # lint
node --test tools/web.test.mjs         # stream parser / grow coalescing / attrs
uv run vixel doctor                    # environment + checkpoint sanity
uv run vixel selftest                  # replay the demo trace through the stream core
```

Model-dependent checks:

```bash
.venv/bin/python tools/convert_model.py --dry-run     # inspect the conversion plan
.venv/bin/python tools/parity.py --check              # token parity, needs fixtures + weights
.venv/bin/python tools/make_trace.py raw.svg          # build a new demo trace
```

The build contract lives in [docs/CONTRACT.md](docs/CONTRACT.md); ownership boundaries
are intentionally respected, so model tooling and docs live under `tools/` and `docs/`.

## Limitations

- **Image-only prompt.** No text instruction, style prompt, or multi-turn editing:
  the prompt is exactly `<image> SVG:` and the only input is one image.
- **One job at a time.** A single GPU slot; concurrent requests get `409 busy`.
- **Local only by default.** The server binds localhost and has no auth. Do not expose it
  to an untrusted network without putting an authenticating proxy in front.
- **~160 tok/s measured decode (8-bit, M1 Max).** A 20k-token SVG is on the order of two minutes, not instant.
- **No agent/repair loop.** The model gets one attempt; the studio repairs syntax, reports
  XML validity and truncation, but it does not re-prompt or iteratively improve the drawing.
- **"Valid SVG" is not a fidelity score.** It means well-formed XML. The model can omit a
  diagram card or connector, distort a boat's sail or a figure's head, or turn a middle dot
  into a hyphen without failing validation. Those are model limitations, not exporter bugs.
- **Opaque exports.** Transparent uploads are flattened onto white before tracing, so the
  SVG and PNG both keep an opaque white background; there is no transparent export.
- **2048² model input, 1024² SVG output, 30k-token ceiling** (20k by default in the
  studio). Dense photographic scenes will be simplified or truncated; the model is
  strongest on charts, diagrams, illustrations, and icons.
- **SVG subset.** The scanner emits allowlisted structural ops and drops scripts, event
  handlers, and external references. Exotic SVG features may be normalized away.
