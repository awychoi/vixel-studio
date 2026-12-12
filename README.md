![Vixel Studio](docs/assets/vixel-studio-lockup.svg)

Drop an image and watch the Unlimited-SVG model draw it as an editable SVG, stroke by stroke. It runs locally on Apple Silicon with MLX, and the app can download and convert models to MLX.

![Vixel Studio with a cropped canvas, the Edit layers panel, resize handles, and one right inspector](docs/assets/studio.jpg)

## Requirements

- Apple Silicon Mac (M1 or newer)
- Python 3.11+ and [uv](https://docs.astral.sh/uv/)
- About 4 GB of disk for the 8-bit checkpoint

The weights are not in this repo. The studio downloads a community 8-bit conversion into `models/`, which is gitignored.

## Run

```bash
uv sync --extra mlx
uv run vixel fetch-model
uv run vixel
```

`vixel` starts the studio on <http://127.0.0.1:8765> and opens the browser. `run.command` does the same from Finder and logs to `artifacts/server.log`.

Try the interface without weights:

```bash
uv run vixel demo
```

The demo replays a recorded token stream, so it needs no model and no MLX. It refuses uploads on purpose.

Other commands:

```bash
uv run vixel serve --port 8766   # server only, no browser
uv run vixel doctor              # Python, MLX, checkpoints, port, demo trace
uv run vixel selftest            # replay the demo trace through the stream core
```

Set `VIXEL_PORT`, `VIXEL_MODEL_DIR`, or `VIXEL_LIBRARY_DIR` to move the port, checkpoints, or saved sessions.

## Use it

Drop an image on the canvas, paste it, or use **Choose** in the Setup tab. Pick a temperature, set a token budget, optionally name the run in the inline title, then trace. Paths appear while the model writes. Finished runs are validated and saved to **Sessions** under `library/`, with SVG and PNG downloads. One header pill owns run state and elapsed time. Live tokens, speed, and elements stay in a strip above the inspector tabs.

Source image, the repaired SVG, the raw token trace, and the run stats are stored per session, retrievable anytime. In **Sessions**, choose **Select**, pick the runs to include or exclude, then **Delete** to remove them in one go.

The right inspector is the only sidebar. **Setup** holds the compact source picker and generation controls. **Code** opens two source views. **Draw** is the raw token feed, marked with a pulsing dot while tokens arrive; its play control replays a saved session on the canvas at 1×, 2× or 4× without invoking the model. **SVG** is the cleaned, validated document saved in the session. **Edit** is an editable copy of that document, saved into the session as `edit.svg`; the canvas follows the active tab, so switching tabs shows the raw, saved, and edited versions of the same drawing. **Metrics** holds TTFT, total time, characters, attempts, the phase timeline, and warnings.

**SVG** and **Edit** open in a local code editor (CodeMirror, XML highlighting, line numbers). **Edit** previews each valid, sanitized change after a 250 ms debounce, then writes the edit into the session; **Undo**, **Redo**, and **Reset** (remove the saved edit) sit in the editor bar. The **Layers** panel lists the top-level layers. Select one to delete it, send it back or forward, or drag any edge or corner handle on the canvas to resize it. Hovering a line outlines the element it draws, and hovering the canvas highlights its source line. An invalid draft never paints: the canvas keeps the last valid document and says so. Copy and Download export the active tab's document.

The canvas footer has a **SVG / Split / Source** segmented control. **Split** compares the source with the current output on a centered draggable handle. The **Pair** menu still lets you choose any two of **Image**, **Draw**, **SVG**, and **Edit**. **Crop** trims empty margins so the canvas fits the drawing. Exports use the measured frame. **↓ SVG** is the primary export alongside **↓ PNG** and **Copy**. The footer zooms from 25% to 400% (⌘/Ctrl-scroll also works). In **Edit**, click an element and drag to move it, or drag an edge or corner handle to resize it; the transform is written back to the code and can be undone. The inspector folds from the topbar toggle, and the layout is remembered. **Seed** lives under **Advanced** so the source and core generation controls stay in view.

## Troubleshooting

- `model_unavailable` means MLX or a checkpoint is missing. Run `uv sync --extra mlx`, then `uv run vixel fetch-model`.
- For a port conflict, pass `--port 8766` or set `VIXEL_PORT`.
- A run that stops before `</svg>` is kept as partial and stays downloadable. Lower the temperature or raise the token budget for another attempt.

<details>
<summary>Technical details</summary>

### How a job runs

The client POSTs the image and parameters to `/api/jobs` and reads the response as SSE. The server preprocesses the upload, hands it to the single worker thread, and streams sanitized structural ops, raw text, and progress back. At EOF the raw text is repaired and validated, the session is saved, and `done` carries the final SVG.

The scanner converts the token stream into DOM operations, so the client replays ops instead of parsing XML. It buffers only the incomplete tail of the stream, which makes it correct across arbitrary chunk splits inside tags, quoted attributes, and entities.

### Design decisions

- **SSE over POST.** Upload and stream are one request, so there is no create-then-subscribe round trip, no temporary URL, and no poll loop. Traffic is server to client, which suits SSE, and `fetch` carries a multipart POST that `EventSource` cannot.
- **Custom scanner.** A parser wants a whole document; model output arrives one token at a time, with tags and values split anywhere. The scanner emits `start`, `attr`, and partial `grow` ops as soon as they are readable, which is what makes the drawing appear live. It also sanitizes: allowlisted elements and attributes, no scripts, no `on*` handlers, no external references.
- **Repair, then validate.** A 20k-token generation is expensive, and model output is often almost valid. The app recovers the first complete `<svg>` or the prefix up to truncation, fixes fences, quoting, entities, and camelCase, then checks geometry. `valid` and `truncated` stay separate facts, because a partial document can be well-formed XML and still incomplete.
- **Sanitize before paint.** Edited drafts go through DOMParser and DOMPurify (fragment-only `<use>`), then the preview strips `<style>` elements, inline `style`, `<image>`, and non-fragment URLs so a draft cannot restyle the app or fetch the network. The live scanner blocks `<style>` too. The preview is not a CSS sandbox; use presentation attributes for styling.
- **No client framework.** Plain ES modules and CSS with no runtime bundler or CDN. Ops batch into one `requestAnimationFrame` pass, and repeated `grow` updates coalesce on the same path before the DOM write. The only third-party runtime code is the prebuilt CodeMirror 6 editor bundle and DOMPurify under `web/vendor/` (see `web/vendor/README.md`).
- **One GPU, one job.** MLX streams are thread-local, so the model loads and runs on one long-lived worker thread. A second request gets `409 busy`. Cancellation is cooperative and checked between tokens.
- **Loop guard.** While a `path`'s `d` or a `polyline`'s `points` grows, the studio watches for a short cycle repeated eight or more times. A detected loop stops the run and repairs the partial document. When a real job loops at a requested temperature below 0.6, it restarts once at 0.6; a retry that loops again is kept as truncated.
- **Demo as a replay.** The demo runs a recorded JSONL trace through the same scanner and SSE path with a fake backend. The interface can be exercised without weights, and behavior stays deterministic.

### Protocol

Events are flat JSON objects carried as SSE frames: `job`, `state`, `ops`, `progress`, `code`, `warning`, `retry`, `done`, `error`, `cancelled`. Each job gets its own `seq`, assigned by the producer.

Ops are plain dicts with a `k` discriminator: `root`, `open`, `start`, `attr`, `grow`, `text`, `add`, `close`. Attribute values are XML-unescaped and already sanitized. Every `open` and `start` is matched by one `close`, including at EOF.

Ops flush at about 30 Hz, progress at about 4 Hz, and a heartbeat comment is sent after one second of silence.

### Model

| | |
|---|---|
| Upstream | [baidu/Unlimited-SVG](https://github.com/baidu/Unlimited-SVG) (MIT) |
| Default checkpoint | `Xylolabs/Unlimited-SVG-MLX-8bit`, about 3.7 GB |
| Parameters | 3.34B, 12 layers, 64 routed experts with top-6 per token |
| Context | 32,768 tokens |
| Input | 2048×2048 RGB, letterboxed, never cropped |
| Output | 1024×1024 SVG coordinates |
| Vision tokens | 1024 per image |
| Prompt | exactly `<image> SVG:` |
| Token cap | 30,000 new tokens, 20,000 by default |

Uploads are EXIF-transposed, flattened onto white, and padded on gray. The 2048² canvas is the vision input; the SVG keeps its own 1024² grid. Transparent images therefore export with an opaque white background.

Measured on an M1 Max with the 8-bit build: about 160 tokens/s decode and 5.7 GB peak memory. The first token takes a few seconds while the vision encoder runs.

### Model management

**Models → Convert** builds a bf16 or fp16 checkpoint with `tools/convert_model.py`. The converter snapshots the upstream repo, patches the config and processor sidecars, runs `mlx_vlm.convert`, and writes checksums to `models/manifest.json`. The dialog streams its log, and generation is paused while it runs. Cancelled or failed runs are cleaned up at the next start.

Switching checkpoints is live. The vision embedding cache is keyed by the prepared image and namespaced per checkpoint.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `VIXEL_HOST` | `127.0.0.1` | Bind address |
| `VIXEL_PORT` | `8765` | HTTP port |
| `VIXEL_BACKEND` | `auto` | `auto`, `mlx`, or `fake` |
| `VIXEL_MODEL_DIR` | `models/` | Checkpoint parent directory |
| `VIXEL_LIBRARY_DIR` | `library/` | Saved sessions |
| `VIXEL_MAX_UPLOAD_MB` | `30` | Upload cap |

</details>

## Credits

Unlimited-SVG is by [Baidu](https://github.com/baidu/Unlimited-SVG). The default MLX conversion is by [Xylolabs](https://huggingface.co/Xylolabs). Inference runs on [Apple MLX](https://github.com/ml-explore/mlx) and [mlx-vlm](https://github.com/Blaizzy/mlx-vlm). Weights are downloaded at runtime and are not distributed here.

## License

Apache-2.0. See [LICENSE](LICENSE). Copyright © 2026 awychoi. The model weights keep their upstream MIT license.
