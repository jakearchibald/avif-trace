# AVIF trace

A web app that explains how AVIF works. It takes an AVIF and decodes it step by step. At each stage it shows the features being used, the state of the image, and how many bits have been consumed.

## Original brief

- This is a Cloudflare project. Use /Users/jarchibald/dev/motion-still as a basis for the setup, including Preact and signals. It targets the latest browsers, so modern features are fine.
- Take an input AVIF and decode it step by step. Visualise the features used at each stage, and how many bits are consumed.
- Show as many intermediate renders as possible: the state of the image at each decoding step, highlighting the features being applied. For example, show things without filters, then apply the filters one at a time.
- This will probably need a forked or patched AVIF decoder. /Users/jarchibald/dev/squoosh is a good reference for building it. Squoosh uses libavif, but dav1d, or another base, might be better, as long as it supports every feature.
- Make it possible to skip to points within the file, e.g. with a slider.
- Make the image zoomable and pannable.
- Behind the image being decoded, show the full image at low opacity.

Items marked **(Q)** are open questions. Items marked **(assumed)** are defaults that can be overruled.

---

## Project setup

This mirrors motion-still:

- pnpm (never npm/npx, enforced by `devEngines`), Vite with `root: 'site'` and `outDir: '../dist'`, `@preact/preset-vite`, `@preact/signals` and TypeScript.
- `wrangler.jsonc` with `assets.directory: ./dist` and no Worker script. It serves static assets only, on the custom domain `avif-trace.jakearchibald.com`.
- `site/public/_headers`: hashed assets are immutable; `index.html` is `no-cache`.
- Scripts: `dev`, `build`, `typecheck`, `test` (Vitest), `preview` (`vite build && wrangler dev`) and `release`.
- Signals are used as in motion-still: avoid reading `.value` during render, and pass signals directly to text and attributes.
- The decoder is single-threaded wasm, so COOP/COEP aren't needed.
- No service worker or PWA manifest at first **(assumed)**. Offline use isn't important for an explainer, and this keeps deploys simple. They can be added later.
- Add a `CLAUDE.md` in the same style as motion-still's once the structure settles.

### Module layout (assumed)

```
codecs/aom/              Makefile, patches/libaom.patch, trace.c (the wasm API), built .js/.wasm (committed)
site/src/
  main.tsx               app shell
  state.ts               signals: file, parse results, trace, cursor, view
  container/             ISOBMFF/HEIF parser (TS), with byte ranges for every box and field
  obu/                   OBU parser and bit reader (TS): sequence header, frame header, metadata
  decode/
    trace.worker.ts      runs the wasm decoder, returns trace + stage buffers
    trace-protocol.ts    the types shared with the worker
  timeline.ts            builds the ordered list of steps from all of the above
  render/
    gpu.ts               WebGPU device/context setup, device-loss recovery
    renderer.ts          stage textures, cursor masking, colour conversion, pan/zoom (WGSL)
    overlays.ts          block outlines, modes, vectors, heatmaps (instanced, from storage buffers)
    compute.ts           compute passes: bit heatmap, histograms, stage differences
    shaders/*.wgsl
  components/            UI: Viewer, Timeline, BitMeter, Inspector, StagePanel, HexView
```

---

## Choosing the decoder

**Decision: libaom's AV1 decoder, built with `CONFIG_INSPECTION=1` and `CONFIG_ACCOUNTING=1`, with our own patches. The container, OBU headers and colour pipeline are done in TypeScript, and libavif isn't used at runtime.**

Why libaom rather than dav1d:

- **Bit accounting already exists.** `CONFIG_ACCOUNTING` wraps every entropy-coded symbol read and records its syntax element name, its position (`x, y` in 4×4 units) and its cost in 1/8 bits, measured from the arithmetic decoder's `tell_frac`. This is the core of the "bits consumed" feature. dav1d has nothing like it.
- **Block inspection already exists.** `CONFIG_INSPECTION` exposes a per-4×4 grid of block size, Y/UV mode, skip, segment, tx size and type, CDEF, CFL alpha, qindex, palette, intrabc, motion vectors and so on. This is what the old AOM "AV1 Analyzer" was built on, and `examples/inspect.c` already has Emscripten exports.
- **Filters run as separate whole-frame passes.** In single-threaded libaom, all tiles are decoded, then deblocking, CDEF, superres and loop restoration each run over the frame in turn. So taking a snapshot between stages is a copy at each boundary. dav1d pipelines all post-filters per superblock row, across threads, in hand-written assembly. That design is good for speed but makes it hard to separate the stages.
- **It's the reference decoder,** so it supports every AV1 tool.
- Speed doesn't matter much here. One still image decoded once in C-only wasm takes seconds at worst, and we only decode once (see "Rendering any point in time").

libgav1 has the same problems as dav1d, without the tooling. A rav1d/Rust or custom TS decoder would be a huge amount of work, for nothing gained.

Why not use libavif at runtime: it only does container parsing, colour conversion and orchestration, and those are exactly what we want to visualise in detail (byte ranges of boxes, each colour conversion step). So they're written in TS. libavif (`avifdec`) is used in tests as the reference for the final output.

### libaom patches (`codecs/aom/patches/libaom.patch`)

Inspection and accounting give block-level data and bit costs. We also need:

1. **Symbol values and order.** Accounting records the name and the bit cost, but not the decoded value. Extend `aom_accounting_record` to take the value too, and keep symbols in decode order. Their indices become the timeline.
2. **Per-transform-block records.** Intra prediction runs per transform block, not per coding block, which is worth explaining. For each tx block, record the plane, position, size, tx type, eob (non-zero coefficient count), the range of symbol indices, and the predictor/residual snapshot described next.
3. **Prediction capture.** libaom writes the predictor into the frame buffer and then adds the inverse transform in place. Patch so the predictor region is copied into a separate "prediction" plane before `av1_inverse_transform_block`. Then residual = recon − pred. Clipping makes this differ from the true residual by at most the clip amount, which is fine for display.
4. **Sparse dequantised coefficients.** Store coefficients up to eob per tx block, in a flat array with offsets. Their size is roughly proportional to the bitrate, so it stays bounded. They're used for the frequency/coefficient view of a selected block.
5. **Stage snapshots.** Copy the frame buffer:
   - after all tiles are decoded (pre-filter reconstruction)
   - after the vertical deblocking pass, and after the horizontal pass. libaom interleaves these per superblock row, so the patch runs each as a full-frame pass instead. The output is identical, because the horizontal pass only depends on vertical results.
   - after CDEF
   - after superres upscaling (if used)
   - after loop restoration
   - after film grain synthesis (if used). libaom applies grain at output, so take a snapshot both before and after.
6. **Filter parameter maps**, for overlays:
   - deblocking: per-edge filter level and length (4/6/8/14 taps), and whether it was applied
   - CDEF: per-64×64 strength index, plus per-8×8 direction and skip
   - loop restoration: per-unit type (none/Wiener/self-guided) and coefficients
   - superres: the scale denominator.
7. **Grain parameters** (which are in the frame header, so the TS parser handles them too), and the generated grain template, for display.

The patch is kept minimal and `#if`-guarded behind a new `CONFIG_TRACE` flag, so we can rebase it onto new libaom releases.

### Wasm API (`codecs/aom/trace.c`)

- `trace_decode(obu_ptr, len) -> TraceResult*`: decodes one AV1 image item (all its OBUs). It returns pointers and lengths for symbols, blocks, tx blocks, coefficients, stage planes and filter maps.
- `trace_free(TraceResult*)`.
- TS reads these from `HEAPU8`, copies them out, and transfers them out of the worker.

### Build

- A Makefile in the squoosh style: pinned libaom version and tarball, version-named fetch stamps, and the patch applied after fetch.
- CMake flags: `CONFIG_AV1_ENCODER=0`, `CONFIG_INSPECTION=1`, `CONFIG_ACCOUNTING=1`, `CONFIG_TRACE=1`, `CONFIG_MULTITHREAD=0`, `AOM_TARGET_CPU=generic`, `CONFIG_RUNTIME_CPU_DETECT=0`, and `-O3 -msimd128` for autovectorisation.
- Emscripten: local `emcc` (6.0.10 is installed), with squoosh's Docker image as a fallback.
- The built `.js` and `.wasm` are committed **(assumed)**, so app development and Cloudflare builds don't need Emscripten.

---

## What gets visualised, in decode order

Each section is a **stage** in the timeline. Every stage has a short prose explanation, its bit/byte cost, and its own visualisation.

### 1. Container (HEIF/ISOBMFF)

- Parse every box with its byte range: `ftyp`, `meta` (`hdlr`, `pitm`, `iloc`, `iinf`/`infe`, `iref`, `iprp`/`ipco`/`ipma`, `idat`), `mdat`, and the AVIF 1.2 minimised `mini` box. For image sequences (`moov`), the first frame is traced like a still, and the UI notes that the remaining frames aren't traced.
- Properties: `ispe`, `pixi`, `av1C`, `colr` (nclx and ICC), `auxC` (alpha, depth), `irot`, `imir`, `clap`, `a1op`, `lsel`, `a1lx`, `clli`, `mdcv`, `cclv`, and gain map (`tmap`).
- Item graph: primary item, alpha (`auxl`), grid (`dimg`), thumbnails (`thmb`), Exif/XMP (`cdsc`), premultiplied (`prem`), gain map.
- Visualisation:
  - a **file byte map**: a bar or treemap of the whole file split into container overhead, AV1 data per item, and metadata
  - the box tree, linked to a hex view.

### 2. OBU stream (per AV1 item)

- OBU headers: temporal delimiter, sequence header, metadata (HDR CLL/MDCV, ITU-T T.35), frame header / frame, tile group and padding.
- The **sequence header** and **frame header** are parsed field by field in TS. Each field gets its bit offset, bit length, value and a one-line explanation. These headers are plain bits, not entropy-coded, so their costs are exact.
- Covered: reduced still picture header, colour config, quantisation params (base qindex, delta-q, quant matrices), segmentation, delta-q/delta-lf, loop filter params, CDEF params, loop restoration params, tx mode, reduced tx set, superres, film grain params, and tile info.
- These values are cross-checked against libaom's in tests.

### 3. Tile decoding (entropy-coded, from the wasm trace)

This is the bulk of the timeline. Order: tile → superblock (64×64 or 128×128) → partition tree → coding block → transform blocks.

At each coding block, show:
- **Partition:** the recursive split as it happens (none/horz/vert/split/horz-A/B, vert-A/B, horz-4, vert-4), drawn as outlines.
- **Mode info:** skip, segment id, delta-q/lf, CDEF index (once per 64×64), and the Y mode (DC, V, H, the directional modes with angle delta, smooth/smooth-V/H, Paeth). Also filter intra, CFL (with alpha values), palette (with its colours and colour-index map), intrabc (with block vectors), and the UV mode.
- **Per transform block:** the predictor appears, then the residual, then the reconstruction. Directional modes get an arrow overlay. Coefficients are shown as a matrix with the scan order.
- **Loop restoration coefficients**, read per restoration unit within the tile data.

The image fills in block by block over the ghost image, which is the browser's own full decode (see Viewer).

### 4. Post-filters (in order)

1. **Deblocking:** vertical edges, then horizontal edges, for Y, U and V. Overlay of filtered edges, coloured by filter length and level.
2. **CDEF:** per 8×8 direction arrows and per 64×64 strength. The before/after difference can be exaggerated.
3. **Superres:** horizontal upscale, from coded width to output width.
4. **Loop restoration:** unit grid coloured by type.
5. **Film grain:** grain template, scaling function graph, before/after.

### 4a. Layered (progressive) images

These are squoosh-style images: an `a1lx`/`lsel` item whose OBUs contain several layers (operating points). Each layer is a frame. Usually the base layer is a small, low-quality intra frame, and later layers are inter frames that predict from the base layer scaled up (reference scaling).

- Each layer is its own section of the timeline (stages 2–4 for each). The viewer can show any layer's output, which is what a browser would show progressively.
- For inter layers, this adds the inter-prediction tools a layered image can use: reference frame choice, motion vectors (usually zero, but they're shown as a vector overlay), scaled reference prediction (the upscaled previous layer is shown as the "reference" input), the inter modes (NEWMV/GLOBALMV/NEARESTMV…), compound and OBMC if present, and interpolation filters. The patched trace records the inter predictor per block, just like the intra predictor.
- Inspection already exposes MVs, reference frames, filters, compound type and motion mode per 4×4, so most of this comes for free from the decoder.
- The bit meter shows how the layers split the bytes.

Each filter can be stepped through as a wipe in its processing order (superblock or unit order). It can also be toggled on its own, e.g. "show final image without CDEF". That needs re-running later stages, so per-filter toggles only work in the wasm decoder (a re-decode with that filter disabled), and they're lazy. **(assumed: worth doing; drop it if it's too complex)**

### 5. Image item composition and colour (TS + WebGPU)

- **Grid:** each grid cell is its own AV1 item, with stages 2–4 each, placed into the canvas.
- **Alpha:** its own AV1 item (monochrome). It's traced like the colour item, then combined, with premultiplication if `prem`.
- **Chroma upsampling** of 4:2:0 and 4:2:2: show the subsampled planes, then the upsampled ones (nearest and bilinear). The AVIF spec doesn't fix a method, so browsers differ.
- **YUV → RGB:** the matrix coefficients and range from nclx (or the sequence header), shown as the matrix. It can show Y/U/V planes on their own.
- **Transfer and primaries:** sRGB, Display P3 or BT.2020. The canvas is configured as `rgba16float`, with `colorSpace` matched to the image (`srgb` or `display-p3`), and `toneMapping: { mode: 'extended' }` for HDR content. So PQ/HLG and gain-mapped images show at real brightness on HDR displays, and the browser clamps them on SDR displays **(assumed: no custom tone mapping at first)**. BT.2020 primaries are converted to the canvas colour space in the shader.
- **Transforms:** `clap` crop, then `irot`, then `imir`, in the order the spec requires.
- **Gain map:** optional, as a later stage. Show the gain map and the SDR/HDR result.

---

## Timeline, slider and bit meter

- `timeline.ts` flattens everything into one ordered list of **steps**: container boxes → header fields → symbols (grouped into blocks) → filter units → composition steps. Each step has `{stage, byteRange or bitRange, cumulativeBits, image-state cursor}`.
- **Slider:** the main slider covers the whole file, with stage segments marked and labelled. When the range is huge (millions of symbols), a second fine slider zooms to the current stage or superblock. Also: keyboard step forward/back by symbol/block/superblock/stage, and a play button with a speed control.
- **Click to seek:** clicking a block in the image jumps the cursor to when that block was decoded.
- **Bit meter:** bits consumed so far out of the file total, split by category (container, headers, partition, modes, coefficients, filter params, padding), as a stacked bar. Entropy-coded bits are fractional (1/8 bit precision). The byte position of the arithmetic decoder is approximate, because of read-ahead, and labelled as such.
- **Bit heatmap overlay:** bits per pixel area, so it's visible where the encoder spent its budget.

## Rendering any point in time

Decode **once**, capturing every stage buffer plus **order maps**. Every cursor position is then a cheap shader pass, so scrubbing is instant.

- Pre-filter reconstruction only changes once per pixel area (when that tx block is reconstructed). So the image at cursor N = `recon` where `order(px) < N`, `pred` or `pred+partial` where `order(px) == N`, and transparent where `order(px) > N`, which shows the ghost behind. `order` is a per-4×4 u32 texture of tx block indices.
- Filter wipes work the same way: the before/after textures, mixed by a per-unit order map.
- **Renderer: WebGPU.** All target browsers support it well enough. WebGPU was chosen over WebGL2 for:
  - HDR canvas output
  - storage buffers, so shaders read the trace records directly
  - compute shaders for the analysis views.
- Planes are uploaded as `r16uint` textures, or `r8uint` for 8-bit, and read with `textureLoad`, so values stay exact. YUV→RGB, upsampling and the transforms all happen in the fragment shader, so the composition stages are just uniforms.
- Block, tx-block and symbol records are uploaded once as storage buffers. Shaders and overlays index into them directly, instead of packing data into textures.
- **Compute passes:**
  - the bit heatmap: symbol bits summed into areas with atomics, recomputed as the cursor moves, so it shows "bits spent so far"
  - residual/coefficient histograms
  - stage-difference images, normalised by a max reduction
  - overlay instance generation, filtered by the cursor and zoom level.
- **Device loss:** on `device.lost`, recreate the device and re-upload from the CPU copies of the trace, which are kept anyway.

## Viewer

- WebGPU canvas, with pan and zoom (wheel, pinch, drag, double-click to zoom). Pointer events handle both mouse and touch.
- Nearest-neighbour sampling when zoomed in, with a pixel grid at high zoom. Block and tx outlines are drawn crisp at any zoom (in screen space).
- **Ghost:** the full image decoded by the browser (`createImageBitmap` on the file) drawn behind, at low opacity (adjustable). It also shows the final result at a glance, and checks our pipeline against it.
- **Overlays** (toggleable): partition, tx blocks, prediction modes (colour plus arrows), skip, qindex/segment, CFL, palette, intrabc vectors, bit heatmap, deblock edges, CDEF directions, LR units.
- **Layout:** an analyzer-style tool. The viewer takes most of the screen, the timeline/slider and bit meter are along the bottom, and a side panel has the inspector plus a short explanation of the current stage and of the feature under the cursor. The explanations are a few sentences each, written for curious web developers, with links to the spec sections.
- **Inspector:** hovering or selecting a block shows its syntax elements with values and bits, its prediction diagram (the neighbouring pixels used, and the direction), and its coefficients.
- **Plane view:** composite RGB, or Y/U/V/alpha on their own. Also a "residual only" view (grey around 0, with gain control) and a "prediction only" view.

## Input

- File picker and drag and drop.
- Two bundled examples, copied into `site/public/examples/` (or imported as assets) from `webdevs.firefox.com/src/pages/_test/prose/_imgs`:
  - `fox-content-width.avif`: a photo, 1392×928, 8-bit 4:4:4, full range, 100 KB
  - `mdn-light.avif`: a screenshot, 1686×1008, 8-bit 4:4:4 with alpha, 27 KB. This shows the alpha item, and probably screen-content tools (palette/intrabc). Check once the trace works, and if they aren't used, consider re-encoding it with `--tune=screen`.
- The examples are picked from the start screen, and one loads by default **(assumed)**.
- Everything runs in the browser. Nothing is uploaded.

## Platform

Desktop only. A modern Chrome, Firefox or Safari on a large screen, with a mouse or trackpad. There's no mobile layout or touch-specific work, beyond pointer events working.

## Performance and memory

- Each stage snapshot is one copy of the YUV planes. For example, a 12 MP 4:2:0 10-bit image is ~36 MB per copy, and up to ~8 copies gives ~290 MB, plus the GPU copies.
- To keep this down: store 8-bit planes as bytes, skip snapshots for stages that aren't used (no superres, LR or grain → no copy), and drop the wasm heap after transfer.
- Desktop only, so memory is generous. Cap the input at around 40 MP (a hard error beyond that), and pick the real limit after measuring.
- Decoding runs in a worker, with progress (superblocks done/total).

## Testing

- **Vitest:**
  - the container and OBU parsers, against libavif's test files (`libavif/tests/data`) and our generated corpus
  - the wasm trace in Node: the final output must be bit-exact with unpatched libaom's output, and the header values must match libaom's
  - the colour pipeline against `avifdec` PNG output, within rounding.
- **Generated corpus** (`scripts/make-corpus.sh`, using avifenc/aomenc): 8/10/12-bit; 4:2:0/4:2:2/4:4:4/4:0:0; alpha with and without premultiplication; grid; tiles; superres; film grain; lossless (WHT, no filters); screen content (palette and intrabc); quant matrices; delta-q and segmentation; 128×128 superblocks; reduced still picture header; `clap`/`irot`/`imir`; ICC; PQ HDR; gain map; `mini` box; squoosh's layered progressive (2 and 3+ layers, with and without alpha); and a short animated file (to check only the first frame is traced).
- Plus the AV1 Argon/conformance streams for decoder coverage, if they turn out to be useful.
- Browser checks: the final render (read back from the GPU) must match the ghost (the native decode) in Chrome, Firefox and Safari.

---

## Decisions (from the user)

- Format: an analyzer-style tool with inline explanations, not a prose-led article.
- Scope: stills (including alpha, grid and gain map) plus layered progressive images. For animated AVIF, only the first frame is traced.
- Inputs: user files, plus two bundled examples (one fox photo and one MDN screenshot).
- Devices: desktop only.
- Rendering: WebGPU (support is good enough in the target browsers). No WebGL fallback.

## Open questions

None at the moment. Items marked **(assumed)** above are defaults that can still be overruled.
