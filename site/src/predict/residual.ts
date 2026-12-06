/**
 * The residual of a transform block, as a sum of 2D basis patterns: one per
 * coded coefficient, scaled by its value.
 *
 * libaom's inverse transforms are integer approximations with rounding at
 * each stage. These are the float transforms they approximate, so sums of
 * the patterns are within a level or so of the decoder's residual (see
 * residual.test.ts), which is close enough to show how each one contributes.
 */
import { B, STAGE, T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

export const Kind1D = { DCT: 'DCT', ADST: 'ADST', FLIPADST: 'flipped ADST', IDTX: 'identity', WHT: 'Walsh–Hadamard' } as const;
export type Kind1D = (typeof Kind1D)[keyof typeof Kind1D];

// libaom's vtx_tab and htx_tab, per TX_TYPE: the vertical (column) and
// horizontal (row) 1D transforms.
const K = [Kind1D.DCT, Kind1D.ADST, Kind1D.FLIPADST, Kind1D.IDTX] as const;
const VTX = [0, 1, 0, 1, 2, 0, 2, 1, 2, 3, 0, 3, 1, 3, 2, 3].map((i) => K[i]);
const HTX = [0, 0, 1, 1, 0, 2, 2, 2, 1, 3, 3, 0, 3, 1, 3, 2].map((i) => K[i]);

// av1_inv_txfm_shift_ls, per TX_SIZE: the row and column output shifts.
const SHIFT0 = [0, -1, -2, -2, -2, 0, 0, -1, -1, -1, -1, -1, -1, -1, -1, -2, -2, -2, -2];

export interface Coef {
  /** Position in the scan order: the order they're coded in. */
  scan: number;
  /** Horizontal and vertical frequency. */
  u: number;
  v: number;
  /** The coded level (signed), the step it's multiplied by, and the result. */
  level: number;
  step: number;
  value: number;
}

export interface Residual {
  image: number;
  txb: number;
  frame: number;
  plane: number;
  /** Position and size in the plane's pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** The coded area: 64-point transforms only code their lowest 32 frequencies. */
  codedW: number;
  codedH: number;
  txType: number;
  rowKind: Kind1D;
  colKind: Kind1D;
  /** Dequantised values are (level × step) >> shift. */
  shift: number;
  eob: number;
  /** Non-zero coefficients in scan order. */
  coefs: Coef[];
}

export function residualOf(res: TraceResult, image: number, txb: number): Residual | null {
  const trace = res.traces[image];
  const t = trace.arrays[V.TXB];
  const o = txb * W.TXB;
  if (t[o + T.TX_TYPE] < 0 || !t[o + T.EOB]) return null;
  const w = t[o + T.W];
  const h = t[o + T.H];
  const codedW = Math.min(32, w);
  const codedH = Math.min(32, h);
  const block = t[o + T.BLOCK];
  const lossless = block >= 0 && trace.arrays[V.BLOCK][block * W.BLOCK + B.LOSSLESS] === 1;
  const txType = t[o + T.TX_TYPE];
  const c = trace.arrays[V.COEF];
  const coefs: Coef[] = [];
  for (let k = t[o + T.COEF_OFFSET], end = k + t[o + T.COEF_COUNT]; k < end; k++) {
    const r = k * W.COEF;
    const pos = c[r + 1];
    // libaom stores coefficients column by column.
    coefs.push({ scan: c[r], u: Math.floor(pos / codedH), v: pos % codedH, level: c[r + 2], step: c[r + 3], value: c[r + 4] });
  }
  return {
    image,
    txb,
    frame: t[o + T.FRAME],
    plane: t[o + T.PLANE],
    x: t[o + T.X],
    y: t[o + T.Y],
    w,
    h,
    codedW,
    codedH,
    txType,
    rowKind: lossless ? Kind1D.WHT : HTX[txType],
    colKind: lossless ? Kind1D.WHT : VTX[txType],
    shift: t[o + T.TX_SHIFT],
    eob: t[o + T.EOB],
    coefs,
  };
}

const basisCache = new Map<string, Float64Array>();

/**
 * A 1D inverse transform as an n×n matrix: entry [i * n + k] is how much
 * frequency k contributes to sample i. These are the orthonormal transforms
 * scaled by √(n/2), which is the gain libaom's 1D inverse transforms have.
 */
export function basis1D(kind: Kind1D, n: number): Float64Array {
  const key = `${kind}/${n}`;
  const hit = basisCache.get(key);
  if (hit) return hit;
  const m = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < n; k++) {
      let v: number;
      switch (kind) {
        case Kind1D.DCT:
          v = Math.cos((Math.PI * (2 * i + 1) * k) / (2 * n)) * (k ? 1 : Math.SQRT1_2);
          break;
        case Kind1D.ADST:
        case Kind1D.FLIPADST: {
          const j = kind === Kind1D.FLIPADST ? n - 1 - i : i;
          // The 4-point ADST is a DST-VII; the longer ones are a DST-IV.
          v =
            n === 4
              ? ((2 * Math.SQRT2) / 3) * Math.sin((Math.PI * (j + 1) * (2 * k + 1)) / 9)
              : Math.sin((Math.PI * (2 * j + 1) * (2 * k + 1)) / (4 * n));
          break;
        }
        case Kind1D.IDTX:
          v = i === k ? Math.sqrt(n / 2) : 0;
          break;
        case Kind1D.WHT: {
          // Sequency-ordered Walsh–Hadamard, as AV1's lossless 4-point WHT.
          const seq = [0, 3, 1, 2][k];
          let bits = 0;
          for (let b = 0; b < 2; b++) if ((i >> b) & (seq >> (1 - b)) & 1) bits++;
          v = (bits & 1 ? -1 : 1) * 0.5;
          break;
        }
      }
      m[i * n + k] = v;
    }
  }
  basisCache.set(key, m);
  return m;
}

/** The overall scale libaom applies on top of the two 1D gains. */
function gain(r: Residual) {
  if (r.rowKind === Kind1D.WHT) return 1 / 4;
  const ratio = Math.log2(r.w / r.h);
  const sizeIndex = TX_SIZE_OF(r.w, r.h);
  // Rows shift by SHIFT0, columns by 4; 2:1 rectangles also scale by 1/√2.
  return 2 ** (SHIFT0[sizeIndex] - 4) * (Math.abs(ratio) === 1 ? Math.SQRT1_2 : 1);
}

const TX_DIMS = [
  [4, 4], [8, 8], [16, 16], [32, 32], [64, 64], [4, 8], [8, 4], [8, 16], [16, 8], [16, 32], [32, 16],
  [32, 64], [64, 32], [4, 16], [16, 4], [8, 32], [32, 8], [16, 64], [64, 16],
];
function TX_SIZE_OF(w: number, h: number) {
  return TX_DIMS.findIndex(([a, b]) => a === w && b === h);
}

/**
 * Adds `scale` × coefficient's pattern into `out` (w × h). With scale 1 and
 * every coefficient, `out` is the residual.
 */
export function addPattern(r: Residual, c: Coef, out: Float64Array, scale = 1) {
  const rows = basis1D(r.colKind, r.h);
  const cols = basis1D(r.rowKind, r.w);
  const a = c.value * gain(r) * scale;
  for (let y = 0; y < r.h; y++) {
    const ry = rows[y * r.h + c.v] * a;
    if (!ry) continue;
    for (let x = 0; x < r.w; x++) out[y * r.w + x] += ry * cols[x * r.w + c.u];
  }
}

/** The residual from the first `count` coefficients (in scan order). */
export function partialResidual(r: Residual, count = r.coefs.length): Float64Array {
  const out = new Float64Array(r.w * r.h);
  for (let i = 0; i < count && i < r.coefs.length; i++) addPattern(r, r.coefs[i], out);
  return out;
}

/** A stage snapshot's pixels over the block, or -1 outside the plane. */
export function stageBlock(res: TraceResult, r: Residual, stage: number): Int32Array | null {
  const pl = res.traces[r.image].frames[r.frame].stages[stage]?.[r.plane];
  if (!pl) return null;
  const out = new Int32Array(r.w * r.h).fill(-1);
  for (let y = 0; y < r.h && r.y + y < pl.height; y++) {
    for (let x = 0; x < r.w && r.x + x < pl.width; x++) out[y * r.w + x] = pl.data[(r.y + y) * pl.width + r.x + x];
  }
  return out;
}

/** The decoder's residual (reconstruction − prediction), or null where it's unknown or clipped. */
export function decodedResidual(res: TraceResult, r: Residual, bitDepth: number) {
  const pred = stageBlock(res, r, STAGE.PRED);
  const recon = stageBlock(res, r, STAGE.RECON);
  if (!pred || !recon) return null;
  const max = (1 << bitDepth) - 1;
  return Array.from(recon, (v, i) => (v < 0 || pred[i] < 0 || v === 0 || v === max ? null : v - pred[i]));
}

/**
 * The order coefficients are coded in, as raster positions (column by column,
 * like libaom stores them) of the coded area. libaom has these as tables; they
 * follow simple rules, checked against every coded coefficient in
 * residual.test.ts.
 */
export function scanOrder(w: number, h: number, txType: number): number[] {
  const pos = (r: number, c: number) => c * h + r;
  const out: number[] = [];
  // V_DCT, V_ADST, V_FLIPADST transform columns only, so scan row by row; the
  // H_ ones the reverse.
  if (txType >= 10 && txType % 2 === 0) {
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) out.push(pos(r, c));
    return out;
  }
  if (txType >= 11 && txType % 2 === 1) {
    for (let c = 0; c < w; c++) for (let r = 0; r < h; r++) out.push(pos(r, c));
    return out;
  }
  // Otherwise by anti-diagonal: alternating (zig-zag) for squares, down-left
  // for tall blocks and up-right for wide ones.
  for (let d = 0; d < w + h - 1; d++) {
    const cells: number[] = [];
    for (let r = Math.max(0, d - w + 1); r <= Math.min(h - 1, d); r++) cells.push(pos(r, d - r));
    const up = w === h ? d % 2 === 0 : w > h;
    out.push(...(up ? cells.reverse() : cells));
  }
  return out;
}
