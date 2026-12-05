# AVIF trace

An explainer that decodes an AVIF step by step: every box, header field and entropy-coded symbol, with the bits each one costs, the image building up block by block, and each post-filter as a wipe. Everything runs in the browser. It's hosted as static assets on Cloudflare Workers, with no Worker script. `plan.md` holds the design and the decisions behind it, so check it before changing behaviour.

## Commands

- `pnpm dev`: Vite dev server.
- `pnpm typecheck`, `pnpm test` (Vitest: `site/src/**/*.test.ts`, which run the real wasm decoder on the bundled examples), `pnpm build` (to `dist/`).
- `pnpm build:codec`: rebuilds `codecs/aom/trace.{js,wasm}` with emscripten. The built files are committed, so this is only needed after changing `trace.c` or the libaom patch.
- Use pnpm, never npm or npx. `devEngines` makes npm fail.

Run typecheck, test and build before saying a change is done.

## Requirements and decisions (from the user)

- Analyzer-style tool with short inline explanations, for curious web developers.
- Scope: stills (including alpha, grid, gain map) and layered progressive images. Animated AVIFs: first frame only.
- Inputs: user files and two bundled examples (`site/public/examples/`). The fox loads by default.
- Desktop only. WebGPU only (no WebGL fallback).
- Preact with signals. Avoid reading `.value` during render where practical. Pass signals directly to text and attributes.

## Architecture

The key idea: decode once, capturing everything, then every step is just uniforms. The wasm decoder records every symbol, header read, block, transform block and filter decision, plus a snapshot of the frame after each stage. `timeline.ts` turns that into an ordered list of steps with per-category bit prefix sums, and per-4×4 "order maps" (the step at which each cell is predicted and reconstructed). The shader compares the current step against the order maps to show each pixel as not-yet-decoded, predicted or reconstructed.

- `codecs/aom/`: libaom (v3.15.3) with `CONFIG_ACCOUNTING`, `CONFIG_INSPECTION` and our `CONFIG_TRACE`. Edit `src/libaom` (fetched by the Makefile, gitignored), then `make -C codecs/aom patch` to regenerate `patches/libaom.patch`. `trace.c` is the wasm API: flat int32 record arrays whose widths and field offsets are mirrored in `site/src/decode/trace-layout.ts`; `trace_layout()` lets `checkLayout()` verify they match.
  - Symbol call sites come from `__FILE__`/`__LINE__`. Clang uses the *last* line of a multi-line macro call, so `scripts/gen-sites.mjs` keys every line of each statement into `decode/libaom-sites.json`. Regenerate it after changing libaom.
  - Symbol bits are deltas of the decoder's `tell_frac` (⅛ bit). Totals must equal the file size exactly; `timeline.test.ts` checks this.
- `predict/intra.ts`: a port of libaom's intra edge building and predictors (including filter intra and CFL). It works from the parameters and neighbour pixels the trace records per tx block (`aom_trace_intra`), and gives each predicted pixel's exact value plus its linear weights over the source pixels. `intra.test.ts` checks every intra tx block in both examples reproduces the decoder's prediction exactly, so keep that passing when touching either side. Neighbour pixels are recorded, not read from the snapshots, because libaom reads up to the 8-aligned frame size, beyond the crop.
- `predict/intrabc.ts`: intra block copy: the source area of each copy, the blocks it overlaps, and small RGB previews from the stage snapshots. Block vectors are whole pixels, stored in ⅛ pixels. `predict/at-step.ts` caches intra predictions for the panel and makes the viewer marks for block copies (intra sources are only shown in the panel).
- `predict/residual.ts`: the residual as a sum of 2D basis patterns, one per coefficient, using the float transforms libaom's integer ones approximate (each 1D transform is orthonormal × √(n/2), then libaom's shifts). `residual.test.ts` checks the full sum is within ±1 of RECON − PRED for every tx block. Coefficients are recorded as they're dequantised (`aom_trace_coef` in `decodetxb.c`), in scan order, with level and step; libaom stores them column by column. The inspector's build-up is shown in the viewer by `state.patch`, an integer texture that replaces part of one plane's reconstruction at one step.
- `container/`: the ISOBMFF/HEIF parser, with bit positions for every field. `obu/`: OBU headers.
- `decode/`: the worker, the trace protocol, and symbol naming/categories (`names.ts`).
- `render/`: WebGPU. `shaders.wgsl` is split into background/frame/overlay modules at the `// ---` markers (`renderer.ts`). `scene.ts` decides what to draw at a step (which stage snapshots, wipe position, grid placement, clap/irot/imir). `overlays.ts` builds instanced rects/lines, each tagged with the step it appears at, so the GPU filters them by the cursor. `colour.ts` has the YUV→RGB, range and gamut maths: chroma is centred on zero after range expansion.
- `components/`: the UI. `inspect.ts` has the lookups the UI uses (symbols, header reads, block map, coefficients).

## Testing in the browser

- Load the app, then drive it from the page: `const s = await import('/src/state.ts')`, then `s.setStep(…)`, `s.planeView.value = …`, `s.overlays.value = new Set([…])`, `await s.openExample('mdn-light.avif')`. `s.timeline.value.stages` lists the stages with their step ranges.
- `scripts/compare-y4m.mjs` compares our decode with `avifdec` output (`test-media/`, gitignored). Our decode has been bit-exact.
- Stop dev servers when finished.

## Conventions

- **Comments** say why. Plain, direct English, British spelling in prose (identifiers like `color` follow the web platform).
- Node runs the TS directly in tests and scripts, so use erasable syntax only: no enums (use `as const` objects) and no parameter properties.
- WGSL reserves some common words (e.g. `set`) as identifiers.
