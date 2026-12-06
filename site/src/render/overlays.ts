/**
 * Overlay geometry: instanced rects and lines in decoded-image coordinates,
 * each tagged with the step at which it appears.
 */
import { BLOCK_H, BLOCK_W, MODE_ANGLE, UV_CFL_PRED, isDirectional } from '../decode/av1.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { B, CDEF_BLK, CDEF_FB, F, LR_INFO, STAGE, T, TILE, V, W } from '../decode/trace-layout.ts';
import type { OverlayId } from '../state.ts';
import { type FrameTimeline, StepKind } from '../timeline.ts';

export const INST_WORDS = 8;

export const Kind = { Fill: 0, Outline: 1, Line: 2 } as const;

export class InstanceList {
  f32: Float32Array;
  u32: Uint32Array;
  count = 0;
  constructor(capacity = 1024) {
    this.f32 = new Float32Array(capacity * INST_WORDS);
    this.u32 = new Uint32Array(this.f32.buffer);
  }
  push(x0: number, y0: number, x1: number, y1: number, colour: number, step: number, kind: number, width = 1) {
    if ((this.count + 1) * INST_WORDS > this.f32.length) {
      const f = new Float32Array(this.f32.length * 2);
      f.set(this.f32);
      this.f32 = f;
      this.u32 = new Uint32Array(f.buffer);
    }
    const o = this.count++ * INST_WORDS;
    this.f32[o] = x0;
    this.f32[o + 1] = y0;
    this.f32[o + 2] = x1;
    this.f32[o + 3] = y1;
    this.u32[o + 4] = colour >>> 0;
    this.u32[o + 5] = step;
    this.u32[o + 6] = kind;
    this.f32[o + 7] = width;
  }
  get data() {
    return this.f32.subarray(0, this.count * INST_WORDS);
  }
}

export function rgba(r: number, g: number, b: number, a = 1): number {
  return ((Math.round(a * 255) << 24) | (Math.round(b) << 16) | (Math.round(g) << 8) | Math.round(r)) >>> 0;
}

export function hsl(h: number, s: number, l: number, a = 1): number {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = s * Math.min(l, 1 - l);
    return 255 * (l - c * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return rgba(f(0), f(8), f(4), a);
}

/** A perceptual-ish ramp from dark blue through to yellow, for heatmaps. */
export function heat(t: number, a = 0.6): number {
  const x = Math.max(0, Math.min(1, t));
  return hsl(250 - x * 200, 0.85, 0.3 + x * 0.35, a);
}

/** Mode colours, also used by the legend. */
export function modeColour(yMode: number, flags: { palette: boolean; intrabc: boolean; inter: boolean; filterIntra: boolean }): number {
  if (flags.intrabc) return rgba(255, 64, 160, 0.5);
  if (flags.inter) return rgba(80, 200, 255, 0.45);
  if (flags.palette) return rgba(255, 200, 0, 0.55);
  if (flags.filterIntra) return rgba(255, 120, 40, 0.5);
  if (yMode === 0) return rgba(120, 120, 120, 0.4);
  if (isDirectional(yMode)) return rgba(100, 120, 255, 0.5);
  if (yMode >= 9 && yMode <= 11) return rgba(80, 220, 120, 0.45);
  if (yMode === 12) return rgba(200, 120, 255, 0.5);
  return rgba(255, 255, 255, 0.3);
}

const CFL_COLOUR = rgba(255, 60, 60, 0.95);

/** A chroma mode in the luma modes' colours (the modes are numbered alike), plus chroma from luma. */
function chromaColour(uvMode: number, palette: boolean): number {
  if (uvMode === UV_CFL_PRED) return CFL_COLOUR;
  const c = modeColour(uvMode, { palette, intrabc: false, inter: false, filterIntra: false });
  // Opaque, so the square stands out from the block's fill.
  return opaque(c);
}

export const MODE_LEGEND: [string, number][] = [
  ['DC', modeColour(0, { palette: false, intrabc: false, inter: false, filterIntra: false })],
  ['Directional', rgba(100, 120, 255, 0.8)],
  ['Smooth', rgba(80, 220, 120, 0.8)],
  ['Paeth', rgba(200, 120, 255, 0.8)],
  ['Filter intra', rgba(255, 120, 40, 0.8)],
  ['Palette', rgba(255, 200, 0, 0.8)],
  ['Intra block copy', rgba(255, 64, 160, 0.8)],
  ['Inter', rgba(80, 200, 255, 0.8)],
  ['Chroma from luma', CFL_COLOUR],
];

/**
 * Residual mode: how each transform block's residual is coded. The 16
 * transform types group into a DCT both ways, an ADST (or flipped ADST) in
 * one or both directions, one direction only (the other is left as is), and
 * no transform at all.
 */
const RESIDUAL_KINDS = [
  { label: 'No residual', colour: rgba(255, 255, 255, 0.5) },
  { label: 'DCT', colour: rgba(80, 120, 255, 0.5) },
  { label: 'DCT and ADST', colour: rgba(80, 220, 120, 0.5) },
  { label: 'ADST', colour: rgba(255, 200, 0, 0.55) },
  { label: 'One direction only', colour: rgba(255, 120, 40, 0.55) },
  { label: 'Identity (no transform)', colour: rgba(255, 64, 160, 0.55) },
];

function residualKind(txType: number, eob: number): number {
  if (eob <= 0) return 0;
  if (txType === 0) return 1;
  if (txType === 9) return 5;
  if (txType >= 10) return 4;
  // ADST_DCT, DCT_ADST, FLIPADST_DCT and DCT_FLIPADST mix the two.
  return txType === 1 || txType === 2 || txType === 4 || txType === 5 ? 2 : 3;
}

/** Opaque, for the corner squares. */
const opaque = (c: number) => ((c & 0xffffff) | (242 << 24)) >>> 0;

export const RESIDUAL_LEGEND: [string, number][] = RESIDUAL_KINDS.map((k) => [k.label, opaque(k.colour)]);

/** For each block and tx block in a coded image, the step at which it's shown. */
export interface StepMaps {
  blockStep: Int32Array;
  txbStep: Int32Array;
}

const stepMapCache = new WeakMap<TraceResult, StepMaps[]>();

export function stepMaps(res: TraceResult, image: number): StepMaps {
  let list = stepMapCache.get(res);
  if (!list) {
    list = [];
    stepMapCache.set(res, list);
  }
  if (list[image]) return list[image];
  const tl = res.timeline;
  const trace = res.traces[image];
  const blockStep = new Int32Array(trace.arrays[V.BLOCK].length / W.BLOCK).fill(-1);
  const txbStep = new Int32Array(trace.arrays[V.TXB].length / W.TXB).fill(-1);
  for (let s = 0; s < tl.count; s++) {
    if (tl.image[s] !== image) continue;
    const k = tl.kind[s];
    if (k === StepKind.Block) blockStep[tl.ref[s]] = s;
    else if (k === StepKind.PredIntra || k === StepKind.Residual) txbStep[tl.ref[s]] = s;
  }
  list[image] = { blockStep, txbStep };
  return list[image];
}

export interface HeatScale {
  /** The values at each end of the ramp. Bits are per pixel, on a square-root ramp; qindex is linear. */
  lo: number;
  hi: number;
  /** Bits: each block's bits per pixel, indexed from the frame's first block. */
  density: Float64Array;
}

const heatCache = new WeakMap<FrameTimeline, Map<string, HeatScale>>();

/** The range a heatmap overlay's colours cover, shared by the overlay and its key. */
export function heatScale(res: TraceResult, ft: FrameTimeline, id: 'bits' | 'qindex'): HeatScale {
  let byId = heatCache.get(ft);
  if (!byId) heatCache.set(ft, (byId = new Map()));
  const cached = byId.get(id);
  if (cached) return cached;
  const tl = res.timeline;
  const trace = res.traces[ft.image];
  const blocks = trace.arrays[V.BLOCK];
  const fr = trace.arrays[V.FRAME].subarray(ft.frame * W.FRAME, (ft.frame + 1) * W.FRAME);
  const bStart = fr[V.BLOCK] / W.BLOCK;
  const bEnd = fr[F.ENDS + V.BLOCK] / W.BLOCK;
  const density = new Float64Array(Math.max(0, bEnd - bStart));
  let result: HeatScale;
  if (id === 'qindex') {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = bStart; i < bEnd; i++) {
      const q = blocks[i * W.BLOCK + B.QINDEX];
      lo = Math.min(lo, q);
      hi = Math.max(hi, q);
    }
    result = { lo, hi, density };
  } else {
    const { blockStep } = stepMaps(res, ft.image);
    const used: number[] = [];
    for (let i = bStart; i < bEnd; i++) {
      const s = blockStep[i];
      if (s < 0) continue;
      // A block's bits run from its step to the next block's: its modes and all its coefficients.
      const next = i + 1 < bEnd ? blockStep[i + 1] : ft.tileStepEnd;
      const o = i * W.BLOCK;
      const bs = blocks[o + B.BSIZE];
      const w = Math.min(BLOCK_W[bs], ft.codedWidth - blocks[o + B.MI_COL] * 4);
      const h = Math.min(BLOCK_H[bs], ft.height - blocks[o + B.MI_ROW] * 4);
      density[i - bStart] = (tl.bitsBefore[next] - tl.bitsBefore[s]) / Math.max(1, w * h);
      used.push(density[i - bStart]);
    }
    used.sort((a, b) => a - b);
    // The top 2% saturate, so a few very expensive blocks don't wash out the rest.
    result = { lo: 0, hi: used[Math.floor(used.length * 0.98)] || 1, density };
  }
  byId.set(id, result);
  return result;
}

interface Placement {
  offset: [number, number];
  scale: [number, number];
}

export function buildOverlay(
  res: TraceResult,
  ft: FrameTimeline,
  id: OverlayId,
  place: Placement,
): InstanceList {
  const out = new InstanceList();
  const trace = res.traces[ft.image];
  const tl = res.timeline;
  const blocks = trace.arrays[V.BLOCK];
  const txbs = trace.arrays[V.TXB];
  const fr = trace.arrays[V.FRAME].subarray(ft.frame * W.FRAME, (ft.frame + 1) * W.FRAME);
  const bStart = fr[V.BLOCK] / W.BLOCK;
  const bEnd = fr[F.ENDS + V.BLOCK] / W.BLOCK;
  const { blockStep, txbStep } = stepMaps(res, ft.image);
  const [ox, oy] = place.offset;
  const [sx, sy] = place.scale;
  const X = (x: number) => ox + x * sx;
  const Y = (y: number) => oy + y * sy;

  const blockRect = (i: number) => {
    const o = i * W.BLOCK;
    const x = blocks[o + B.MI_COL] * 4;
    const y = blocks[o + B.MI_ROW] * 4;
    const bs = blocks[o + B.BSIZE];
    return [x, y, Math.min(x + BLOCK_W[bs], ft.codedWidth), Math.min(y + BLOCK_H[bs], ft.height)] as const;
  };

  switch (id) {
    case 'blocks':
      for (let i = bStart; i < bEnd; i++) {
        const [x0, y0, x1, y1] = blockRect(i);
        out.push(X(x0), Y(y0), X(x1), Y(y1), rgba(255, 255, 255, 0.5), blockStep[i], Kind.Outline, 1);
      }
      break;
    case 'tx': {
      const tStart = fr[V.TXB] / W.TXB;
      const tEnd = fr[F.ENDS + V.TXB] / W.TXB;
      for (let i = tStart; i < tEnd; i++) {
        const o = i * W.TXB;
        if (txbs[o + T.PLANE] !== 0) continue;
        const x = txbs[o + T.X];
        const y = txbs[o + T.Y];
        const colour = txbs[o + T.EOB] ? rgba(0, 230, 255, 0.55) : rgba(0, 230, 255, 0.2);
        out.push(X(x), Y(y), X(x + txbs[o + T.W]), Y(y + txbs[o + T.H]), colour, txbStep[i], Kind.Outline, 1);
      }
      break;
    }
    case 'txtype': {
      // Luma transform blocks are filled; chroma gets a corner square (from U, or V if U has no residual).
      const tStart = fr[V.TXB] / W.TXB;
      const tEnd = fr[F.ENDS + V.TXB] / W.TXB;
      for (let i = tStart; i < tEnd; i++) {
        const o = i * W.TXB;
        if (txbs[o + T.PLANE] !== 0) continue;
        const x = txbs[o + T.X];
        const y = txbs[o + T.Y];
        const kind = residualKind(txbs[o + T.TX_TYPE], txbs[o + T.EOB]);
        out.push(X(x), Y(y), X(x + txbs[o + T.W]), Y(y + txbs[o + T.H]), RESIDUAL_KINDS[kind].colour, txbStep[i], Kind.Fill);
      }
      for (let i = tStart; i < tEnd; i++) {
        const o = i * W.TXB;
        if (txbs[o + T.PLANE] !== 1) continue;
        // V's tx block for the same area follows U's.
        const v = i + 1 < tEnd && txbs[(i + 1) * W.TXB + T.PLANE] === 2 ? (i + 1) * W.TXB : -1;
        const useV = txbs[o + T.EOB] <= 0 && v >= 0 && txbs[v + T.EOB] > 0;
        const src = useV ? v : o;
        const kind = residualKind(txbs[src + T.TX_TYPE], txbs[src + T.EOB]);
        // Chroma positions are in chroma pixels.
        const lx = txbs[o + T.X] << ft.ssX;
        const ly = txbs[o + T.Y] << ft.ssY;
        const size = Math.min(6, (txbs[o + T.W] << ft.ssX) / 4, (txbs[o + T.H] << ft.ssY) / 4);
        if (size < 2) continue;
        out.push(X(lx + 1), Y(ly + 1), X(lx + 1 + size), Y(ly + 1 + size), opaque(RESIDUAL_KINDS[kind].colour), txbStep[useV ? i + 1 : i], Kind.Fill);
      }
      break;
    }
    case 'modes':
      for (let i = bStart; i < bEnd; i++) {
        const o = i * W.BLOCK;
        const [x0, y0, x1, y1] = blockRect(i);
        const mode = blocks[o + B.Y_MODE];
        const colour = modeColour(mode, {
          palette: blocks[o + B.PAL_Y] > 0,
          intrabc: blocks[o + B.INTRABC] > 0,
          inter: blocks[o + B.IS_INTER] > 0,
          filterIntra: blocks[o + B.FILTER_INTRA] >= 0,
        });
        out.push(X(x0), Y(y0), X(x1), Y(y1), colour, blockStep[i], Kind.Fill);
        if (!blocks[o + B.IS_INTER] && !blocks[o + B.INTRABC] && isDirectional(mode) && blocks[o + B.PAL_Y] === 0) {
          const angle = ((MODE_ANGLE[mode] + blocks[o + B.ANGLE_Y] * 3) * Math.PI) / 180;
          const cx = (x0 + x1) / 2;
          const cy = (y0 + y1) / 2;
          const r = Math.min(x1 - x0, y1 - y0) * 0.4;
          // Prediction comes from the direction the angle points to (above/left).
          out.push(X(cx - Math.cos(angle) * r), Y(cy + Math.sin(angle) * r), X(cx + Math.cos(angle) * r), Y(cy - Math.sin(angle) * r), rgba(255, 255, 255, 0.8), blockStep[i], Kind.Line, 1.5);
        }
        // A corner square for the chroma mode.
        const size = Math.min(6, (x1 - x0) / 4, (y1 - y0) / 4);
        if (size < 2) continue;
        const intra = !blocks[o + B.IS_INTER] && !blocks[o + B.INTRABC];
        if (intra && ft.planes > 1 && blocks[o + B.CHROMA_REF]) {
          const cx = x0 + 1;
          out.push(X(cx), Y(y0 + 1), X(cx + size), Y(y0 + 1 + size), chromaColour(blocks[o + B.UV_MODE], blocks[o + B.PAL_UV] > 0), blockStep[i], Kind.Fill);
        }
      }
      break;
    case 'bits': {
      const { hi, density } = heatScale(res, ft, 'bits');
      for (let i = bStart; i < bEnd; i++) {
        if (blockStep[i] < 0) continue;
        const [x0, y0, x1, y1] = blockRect(i);
        out.push(X(x0), Y(y0), X(x1), Y(y1), heat(Math.sqrt(density[i - bStart] / hi), 0.65), blockStep[i], Kind.Fill);
      }
      break;
    }
    case 'qindex': {
      const { lo, hi } = heatScale(res, ft, 'qindex');
      for (let i = bStart; i < bEnd; i++) {
        const q = blocks[i * W.BLOCK + B.QINDEX];
        const [x0, y0, x1, y1] = blockRect(i);
        out.push(X(x0), Y(y0), X(x1), Y(y1), heat(hi > lo ? (q - lo) / (hi - lo) : 0.5, 0.55), blockStep[i], Kind.Fill);
      }
      break;
    }
    case 'skip':
      for (let i = bStart; i < bEnd; i++) {
        if (!blocks[i * W.BLOCK + B.SKIP]) continue;
        const [x0, y0, x1, y1] = blockRect(i);
        out.push(X(x0), Y(y0), X(x1), Y(y1), rgba(40, 255, 120, 0.4), blockStep[i], Kind.Fill);
      }
      break;
    case 'vectors':
      for (let i = bStart; i < bEnd; i++) {
        const o = i * W.BLOCK;
        if (!blocks[o + B.IS_INTER] && !blocks[o + B.INTRABC]) continue;
        const [x0, y0, x1, y1] = blockRect(i);
        const cx = (x0 + x1) / 2;
        const cy = (y0 + y1) / 2;
        // Vectors are in 1/8 pixels and point to the source of the prediction.
        const dx = blocks[o + B.MV0_COL] / 8;
        const dy = blocks[o + B.MV0_ROW] / 8;
        const colour = blocks[o + B.INTRABC] ? rgba(255, 64, 160, 0.9) : rgba(80, 200, 255, 0.9);
        out.push(X(cx), Y(cy), X(cx + dx), Y(cy + dy), colour, blockStep[i], Kind.Line, 1.5);
        out.push(X(cx + dx) - 1, Y(cy + dy) - 1, X(cx + dx) + 1, Y(cy + dy) + 1, colour, blockStep[i], Kind.Fill);
        if (blocks[o + B.INTRABC]) {
          // The source region.
          out.push(X(x0 + dx), Y(y0 + dy), X(x1 + dx), Y(y1 + dy), rgba(255, 64, 160, 0.5), blockStep[i], Kind.Outline, 1);
        }
      }
      break;
    case 'deblock': {
      const edges = trace.arrays[V.EDGE];
      const eStart = fr[V.EDGE] / W.EDGE;
      const eEnd = fr[F.ENDS + V.EDGE] / W.EDGE;
      const rangeV = ft.filterSteps[STAGE.DEBLOCK_V];
      const rangeH = ft.filterSteps[STAGE.DEBLOCK_H];
      for (let i = eStart; i < eEnd; i++) {
        const o = i * W.EDGE;
        const plane = edges[o] & 3;
        if (plane !== 0) continue;
        const dir = edges[o] >> 2;
        const x = edges[o + 1];
        const y = edges[o + 2];
        const len = edges[o + 3] & 255;
        const range = dir === 0 ? rangeV : rangeH;
        if (!range) continue;
        const row = Math.min(range[1] - range[0] - 1, Math.floor(y / ft.filterRowHeight));
        const step = range[0] + row;
        const colour = len >= 14 ? rgba(255, 140, 0, 0.8) : len >= 8 ? rgba(120, 255, 80, 0.8) : rgba(80, 160, 255, 0.8);
        if (dir === 0) out.push(X(x), Y(y), X(x), Y(y + 4), colour, step, Kind.Line, 1.5);
        else out.push(X(x), Y(y), X(x + 4), Y(y), colour, step, Kind.Line, 1.5);
      }
      break;
    }
    case 'cdef': {
      const fbs = trace.arrays[V.CDEF_FB];
      const cb = trace.arrays[V.CDEF_BLK];
      const range = ft.filterSteps[STAGE.CDEF];
      if (!range) break;
      // CDEF records belong to this frame: they're written between this frame's
      // other records, so use the frame's array range.
      const fStart = fr[V.CDEF_FB] / W.CDEF_FB;
      const fEnd = fr[F.ENDS + V.CDEF_FB] / W.CDEF_FB;
      for (let i = fStart; i < fEnd; i++) {
        const o = i * W.CDEF_FB;
        const strength = fbs[o + CDEF_FB.STRENGTH_IDX];
        const yPri = fbs[o + CDEF_FB.Y_PRI];
        const ySec = fbs[o + CDEF_FB.Y_SEC];
        const row = Math.min(range[1] - range[0] - 1, Math.floor((fbs[o + CDEF_FB.FBR] * 64) / ft.filterRowHeight));
        const step = range[0] + row;
        const x0 = fbs[o + CDEF_FB.FBC] * 64;
        const y0 = fbs[o + CDEF_FB.FBR] * 64;
        out.push(X(x0), Y(y0), X(Math.min(x0 + 64, ft.codedWidth)), Y(Math.min(y0 + 64, ft.height)), rgba(255, 255, 255, 0.25), step, Kind.Outline, 1);
        if (strength < 0 || (yPri === 0 && ySec === 0)) continue;
        const colour = hsl(40 + yPri * 12, 0.9, 0.6, 0.85);
        const start = fbs[o + CDEF_FB.BLK_START];
        const n = fbs[o + CDEF_FB.BLK_COUNT];
        for (let k = start; k < start + n; k++) {
          const bo = k * W.CDEF_BLK;
          const cx = cb[bo + CDEF_BLK.BX8] * 8 + 4;
          const cy = cb[bo + CDEF_BLK.BY8] * 8 + 4;
          const a = ((45 - cb[bo + CDEF_BLK.DIR] * 22.5) * Math.PI) / 180;
          out.push(X(cx - Math.cos(a) * 3), Y(cy + Math.sin(a) * 3), X(cx + Math.cos(a) * 3), Y(cy - Math.sin(a) * 3), colour, step, Kind.Line, 1.25);
        }
      }
      break;
    }
    case 'lr': {
      const range = ft.filterSteps[STAGE.LR];
      if (!range) break;
      const unit = fr[F.LR_UNIT_SIZE];
      const cols = fr[F.LR_HORZ_UNITS];
      const info = trace.arrays[V.LR_INFO];
      for (let i = 0; i < info.length; i += W.LR_INFO) {
        if (info[i + LR_INFO.FRAME] !== ft.frame || info[i + LR_INFO.PLANE] !== 0) continue;
        const u = info[i + LR_INFO.UNIT];
        const type = info[i + LR_INFO.TYPE];
        const x0 = (u % cols) * unit;
        const y0 = Math.floor(u / cols) * unit;
        const x1 = Math.min(x0 + unit, ft.width);
        const y1 = Math.min(y0 + unit, ft.height);
        const row = Math.min(range[1] - range[0] - 1, Math.floor(y0 / ft.filterRowHeight));
        const colour = type === 1 ? rgba(180, 100, 255, 0.3) : type === 2 ? rgba(60, 220, 140, 0.3) : rgba(0, 0, 0, 0);
        out.push(X(x0), Y(y0), X(x1), Y(y1), colour, range[0] + row, Kind.Fill);
        out.push(X(x0), Y(y0), X(x1), Y(y1), rgba(255, 255, 255, 0.4), range[0] + row, Kind.Outline, 1);
      }
      break;
    }
    case 'tiles': {
      const tiles = trace.arrays[V.TILE];
      const sb = fr[F.SB_SIZE];
      const cols = fr[F.TILE_COLS];
      const rows = fr[F.TILE_ROWS];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x0 = fr[F.TILE_COL_START + c] * sb;
          const x1 = Math.min(fr[F.TILE_COL_START + c + 1] * sb, ft.codedWidth);
          const y0 = fr[F.TILE_ROW_START + r] * sb;
          const y1 = Math.min(fr[F.TILE_ROW_START + r + 1] * sb, ft.height);
          out.push(X(x0), Y(y0), X(x1), Y(y1), rgba(255, 220, 0, 0.8), ft.tileStepStart, Kind.Outline, 2);
        }
      }
      void tiles;
      void TILE;
      break;
    }
  }
  return out;
}
