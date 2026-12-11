/**
 * Intra prediction, rebuilt from the trace: a port of libaom's edge building
 * and predictors (av1/common/reconintra.c, aom_dsp/intrapred.c, cfl.c).
 *
 * Each sample carries its exact integer value, and optionally its weights over
 * the source pixels it came from. Every predictor except Paeth (a choice) is a
 * weighted sum of the edge pixels, so the weights say exactly where each
 * predicted pixel came from, and how much from each. Rounding and clipping
 * only affect the values; the weights are the unrounded linear maps.
 *
 * The exact values must match the decoder's own prediction, which checks the
 * port (see intra.test.ts).
 */
import { cflAlphas } from '../decode/av1.ts';
import { B, F, STAGE, T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

const NEED_LEFT = 1 << 1;
const NEED_ABOVE = 1 << 2;
const NEED_ABOVELEFT = 1 << 4;
const EXTEND_MODES = [
  NEED_ABOVE | NEED_LEFT,
  NEED_ABOVE,
  NEED_LEFT,
  NEED_ABOVE,
  NEED_LEFT | NEED_ABOVE | NEED_ABOVELEFT,
  NEED_LEFT | NEED_ABOVE | NEED_ABOVELEFT,
  NEED_LEFT | NEED_ABOVE | NEED_ABOVELEFT,
  NEED_LEFT,
  NEED_ABOVE,
  NEED_LEFT | NEED_ABOVE,
  NEED_LEFT | NEED_ABOVE,
  NEED_LEFT | NEED_ABOVE,
  NEED_LEFT | NEED_ABOVE | NEED_ABOVELEFT,
];
const DC_PRED = 0;
const SMOOTH_PRED = 9;
const SMOOTH_V_PRED = 10;
const SMOOTH_H_PRED = 11;
const PAETH_PRED = 12;
const UV_CFL_PRED = 13;
const FILTER_INTRA_MODES = 5;

// prettier-ignore
const DR_INTRA_DERIVATIVE: Record<number, number> = {
  3: 1023, 6: 547, 9: 372, 14: 273, 17: 215, 20: 178, 23: 151, 26: 132, 29: 116, 32: 102, 36: 90, 39: 80,
  42: 71, 45: 64, 48: 57, 51: 51, 54: 45, 58: 40, 61: 35, 64: 31, 67: 27, 70: 23, 73: 19, 76: 15, 81: 11,
  84: 7, 87: 3,
};

// prettier-ignore
const SMOOTH_WEIGHTS = [
  255, 149, 85, 64,
  255, 197, 146, 105, 73, 50, 37, 32,
  255, 225, 196, 170, 145, 123, 102, 84, 68, 54, 43, 33, 26, 20, 17, 16,
  255, 240, 225, 210, 196, 182, 169, 157, 145, 133, 122, 111, 101, 92, 83, 74,
  66, 59, 52, 45, 39, 34, 29, 25, 21, 17, 14, 12, 10, 9, 8, 8,
  255, 248, 240, 233, 225, 218, 210, 203, 196, 189, 182, 176, 169, 163, 156,
  150, 144, 138, 133, 127, 121, 116, 111, 106, 101, 96, 91, 86, 82, 77, 73, 69,
  65, 61, 57, 54, 50, 47, 44, 41, 38, 35, 32, 29, 27, 25, 22, 20, 18, 16, 15,
  13, 12, 10, 9, 8, 7, 6, 6, 5, 5, 4, 4, 4,
];

// prettier-ignore
export const FILTER_INTRA_TAPS = [
  [[-6, 10, 0, 0, 0, 12, 0], [-5, 2, 10, 0, 0, 9, 0], [-3, 1, 1, 10, 0, 7, 0], [-3, 1, 1, 2, 10, 5, 0],
   [-4, 6, 0, 0, 0, 2, 12], [-3, 2, 6, 0, 0, 2, 9], [-3, 2, 2, 6, 0, 2, 7], [-3, 1, 2, 2, 6, 3, 5]],
  [[-10, 16, 0, 0, 0, 10, 0], [-6, 0, 16, 0, 0, 6, 0], [-4, 0, 0, 16, 0, 4, 0], [-2, 0, 0, 0, 16, 2, 0],
   [-10, 16, 0, 0, 0, 0, 10], [-6, 0, 16, 0, 0, 0, 6], [-4, 0, 0, 16, 0, 0, 4], [-2, 0, 0, 0, 16, 0, 2]],
  [[-8, 8, 0, 0, 0, 16, 0], [-8, 0, 8, 0, 0, 16, 0], [-8, 0, 0, 8, 0, 16, 0], [-8, 0, 0, 0, 8, 16, 0],
   [-4, 4, 0, 0, 0, 0, 16], [-4, 0, 4, 0, 0, 0, 16], [-4, 0, 0, 4, 0, 0, 16], [-4, 0, 0, 0, 4, 0, 16]],
  [[-2, 8, 0, 0, 0, 10, 0], [-1, 3, 8, 0, 0, 6, 0], [-1, 2, 3, 8, 0, 4, 0], [0, 1, 2, 3, 8, 2, 0],
   [-1, 4, 0, 0, 0, 3, 10], [-1, 3, 4, 0, 0, 4, 6], [-1, 2, 3, 4, 0, 4, 4], [-1, 2, 2, 3, 4, 3, 3]],
  [[-12, 14, 0, 0, 0, 14, 0], [-10, 0, 14, 0, 0, 12, 0], [-9, 0, 0, 14, 0, 11, 0], [-8, 0, 0, 0, 14, 10, 0],
   [-10, 12, 0, 0, 0, 0, 14], [-9, 1, 12, 0, 0, 0, 12], [-8, 0, 0, 12, 0, 1, 11], [-7, 0, 0, 1, 12, 1, 9]],
];

const EDGE_KERNELS = [
  [0, 4, 8, 4, 0],
  [0, 5, 6, 5, 0],
  [2, 4, 4, 4, 2],
];

function edgeFilterStrength(bs0: number, bs1: number, delta: number, type: number): number {
  const d = Math.abs(delta);
  const wh = bs0 + bs1;
  let s = 0;
  if (type === 0) {
    if (wh <= 8) {
      if (d >= 56) s = 1;
    } else if (wh <= 16) {
      if (d >= 40) s = 1;
    } else if (wh <= 24) {
      if (d >= 8) s = 1;
      if (d >= 16) s = 2;
      if (d >= 32) s = 3;
    } else if (wh <= 32) {
      if (d >= 1) s = 1;
      if (d >= 4) s = 2;
      if (d >= 32) s = 3;
    } else if (d >= 1) s = 3;
  } else if (wh <= 8) {
    if (d >= 40) s = 1;
    if (d >= 64) s = 2;
  } else if (wh <= 16) {
    if (d >= 20) s = 1;
    if (d >= 48) s = 2;
  } else if (wh <= 24) {
    if (d >= 4) s = 3;
  } else if (d >= 1) s = 3;
  return s;
}

function useEdgeUpsample(bs0: number, bs1: number, delta: number, type: number): boolean {
  const d = Math.abs(delta);
  if (d === 0 || d >= 40) return false;
  return type ? bs0 + bs1 <= 8 : bs0 + bs1 <= 16;
}

/** A sample: its exact value, and (when tracking) its weights over the sources. */
interface S {
  v: number;
  w: Float64Array | null;
}

/** Where a source pixel is, in plane coordinates. Source 0 is "a fixed value" (no neighbour). */
export type Source = { kind: 'fixed' } | { kind: 'above' | 'left' | 'corner'; x: number; y: number };

class Alg {
  readonly n: number;
  readonly track: boolean;
  readonly max: number;
  constructor(n: number, track: boolean, bitDepth: number) {
    this.n = n;
    this.track = track;
    this.max = (1 << bitDepth) - 1;
  }
  unit(index: number, v: number): S {
    if (!this.track) return { v, w: null };
    const w = new Float64Array(this.n);
    w[index] = 1;
    return { v, w };
  }
  /** Round2(Σ k·s, shift), optionally clipped to the pixel range. */
  lin(terms: [S, number][], shift: number, clip = false): S {
    let sum = 0;
    for (const [s, k] of terms) sum += s.v * k;
    let v = shift ? (sum + (1 << (shift - 1))) >> shift : sum;
    if (clip) v = Math.max(0, Math.min(this.max, v));
    let w: Float64Array | null = null;
    if (this.track) {
      w = new Float64Array(this.n);
      const scale = 1 / (1 << shift);
      for (const [s, k] of terms) {
        if (!k) continue;
        const sw = s.w!;
        const f = k * scale;
        for (let i = 0; i < this.n; i++) w[i] += sw[i] * f;
      }
    }
    return { v, w };
  }
  /** (Σ s + count/2) / count, as the DC predictors do. */
  average(samples: S[]): S {
    const count = samples.length;
    let sum = 0;
    for (const s of samples) sum += s.v;
    const v = Math.floor((sum + (count >> 1)) / count);
    let w: Float64Array | null = null;
    if (this.track) {
      w = new Float64Array(this.n);
      for (const s of samples) for (let i = 0; i < this.n; i++) w[i] += s.w![i] / count;
    }
    return { v, w };
  }
}

export interface IntraPrediction {
  image: number;
  txb: number;
  plane: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 1 DC/smooth/Paeth, 2 directional/filter intra, 3 palette. */
  kind: number;
  mode: number;
  angle: number;
  filterMode: number;
  sources: Source[];
  /** The value of each source (fixed sources: the value used, if any). */
  sourceValues: Int32Array;
  /** Per predicted pixel (row-major), the weight of each source: [pixel * sources.length + source]. */
  weights: Float32Array | null;
  /** The predicted pixels, exactly. */
  predicted: Int32Array;
  /** Paeth: which neighbour each pixel took (0 left, 1 above, 2 above-left). */
  paeth?: Uint8Array;
  /**
   * CFL: the DC prediction it starts from, the luma subsampled to the chroma
   * block's size and its average (both in ⅛ units), the luma term added to
   * each pixel, and the luma area it came from (luma plane coordinates).
   */
  cfl?: { alphaQ3: number; dc: Int32Array; lumaQ3: Int32Array; lumaAvgQ3: number; term: Int32Array; luma: [number, number, number, number] };
  /** Notes on how the edge was built, for the explanation. */
  notes: string[];
}

/** The prediction of an intra transform block, or null if it wasn't recorded (or is inter). */
export function intraPrediction(res: TraceResult, image: number, txb: number, track = true): IntraPrediction | null {
  const trace = res.traces[image];
  const t = trace.arrays[V.TXB];
  const o = txb * W.TXB;
  const kind = t[o + T.INTRA_KIND];
  if (!kind || t[o + T.IS_INTER]) return null;
  const frame = t[o + T.FRAME];
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const bitDepth = fr[F.BIT_DEPTH] || 8;
  const plane = t[o + T.PLANE];
  const x = t[o + T.X];
  const y = t[o + T.Y];
  const w = t[o + T.W];
  const h = t[o + T.H];
  const mode = t[o + T.INTRA_MODE];
  const angle = t[o + T.P_ANGLE];
  const filterMode = t[o + T.FILTER_MODE];
  const nTop = t[o + T.N_TOP];
  const nTopRight = t[o + T.N_TOPRIGHT];
  const nLeft = t[o + T.N_LEFT];
  const nBottomLeft = t[o + T.N_BOTTOMLEFT];
  const nAbove = nTop + Math.max(0, nTopRight);
  const nLeftAll = nLeft + Math.max(0, nBottomLeft);
  const notes: string[] = [];

  // Sources: 0 fixed, 1 the above-left corner, then above, then left.
  const sources: Source[] = [{ kind: 'fixed' }, { kind: 'corner', x: x - 1, y: y - 1 }];
  for (let i = 0; i < nAbove; i++) sources.push({ kind: 'above', x: x + i, y: y - 1 });
  for (let i = 0; i < nLeftAll; i++) sources.push({ kind: 'left', x: x - 1, y: y + i });
  const n = sources.length;
  const sourceValues = new Int32Array(n);
  const edge = trace.arrays[V.INTRA_EDGE];
  const eo = t[o + T.EDGE_OFFSET];
  if (kind !== 3) for (let i = 1; i < n; i++) sourceValues[i] = edge[eo + i - 1];

  const result: IntraPrediction = {
    image,
    txb,
    plane,
    x,
    y,
    w,
    h,
    kind,
    mode,
    angle,
    filterMode,
    sources,
    sourceValues,
    weights: null,
    predicted: new Int32Array(w * h),
    notes,
  };
  if (kind === 3) {
    // Palette: the colours come from the bitstream, not neighbours.
    const pred = trace.frames[frame].stages[STAGE.PRED]?.[plane];
    if (pred) for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) result.predicted[r * w + c] = pred.data[(y + r) * pred.width + x + c] ?? 0;
    return result;
  }

  const alg = new Alg(n, track, bitDepth);
  const base = 128 << (bitDepth - 8);
  const fixed = (v: number) => alg.unit(0, v);
  const aboveRef = (i: number) => (i < 0 ? alg.unit(1, sourceValues[1]) : alg.unit(2 + i, sourceValues[2 + i]));
  const leftRef = (i: number) => alg.unit(2 + nAbove + i, sourceValues[2 + nAbove + i]);

  const out: S[] = new Array(w * h);
  const fill = (s: S) => out.fill(s);

  // The edges, with room before index 0 (libaom's above_data + 16).
  const OFF = 16;
  const SIZE = 64 * 2 + 32;
  const above: S[] = [];
  const left: S[] = [];
  const A = (i: number) => above[OFF + i];
  const L = (i: number) => left[OFF + i];
  const setA = (i: number, s: S) => (above[OFF + i] = s);
  const setL = (i: number, s: S) => (left[OFF + i] = s);

  const isDr = mode >= 1 && mode <= 8 && filterMode === FILTER_INTRA_MODES;
  const useFilterIntra = filterMode !== FILTER_INTRA_MODES;
  let needLeft = (EXTEND_MODES[mode] & NEED_LEFT) !== 0;
  let needAbove = (EXTEND_MODES[mode] & NEED_ABOVE) !== 0;
  let needAboveLeft = (EXTEND_MODES[mode] & NEED_ABOVELEFT) !== 0;

  if (kind === 2) {
    const leftDefault = fixed(base + 1);
    const aboveDefault = fixed(base - 1);
    for (let i = 0; i < SIZE; i++) {
      left[i] = leftDefault;
      above[i] = aboveDefault;
    }
    if (isDr) {
      if (angle <= 90) [needAbove, needLeft, needAboveLeft] = [true, false, true];
      else if (angle < 180) [needAbove, needLeft, needAboveLeft] = [true, true, true];
      else [needAbove, needLeft, needAboveLeft] = [false, true, true];
    }
    if (useFilterIntra) needLeft = needAbove = needAboveLeft = true;
  } else {
    if (needLeft) for (let i = 0; i < SIZE; i++) left[i] = fixed(base + 1);
    if (needAbove) for (let i = 0; i < SIZE; i++) above[i] = fixed(base - 1);
  }

  if ((!needAbove && nLeft === 0) || (!needLeft && nTop === 0)) {
    // No usable neighbours on the side this mode needs: a flat block.
    notes.push('The neighbours this mode needs aren’t available, so the block is filled with a single value.');
    fill(needLeft ? (nTop > 0 ? aboveRef(0) : fixed(base + 1)) : nLeft > 0 ? leftRef(0) : fixed(base - 1));
    return finish();
  }

  if (needLeft) {
    const needed = h + (kind === 2 && nBottomLeft >= 0 ? w : 0);
    let i = 0;
    if (nLeft > 0) {
      for (; i < nLeft; i++) setL(i, leftRef(i));
      if (kind === 2 && nBottomLeft > 0) for (; i < h + nBottomLeft; i++) setL(i, leftRef(i));
      if (i < needed) {
        const last = L(i - 1);
        for (; i < needed; i++) setL(i, last);
        notes.push('Some left/below-left neighbours aren’t decoded yet, so the last available one is repeated.');
      }
    } else if (nTop > 0) {
      for (; i < needed; i++) setL(i, aboveRef(0));
      notes.push('There are no left neighbours, so the first pixel above stands in for them.');
    }
  }
  if (needAbove) {
    const needed = w + (kind === 2 && nTopRight >= 0 ? h : 0);
    let i = 0;
    if (nTop > 0) {
      for (; i < nTop; i++) setA(i, aboveRef(i));
      if (kind === 2 && nTopRight > 0) for (; i < w + nTopRight; i++) setA(i, aboveRef(i));
      if (i < needed) {
        const last = A(i - 1);
        for (; i < needed; i++) setA(i, last);
        notes.push('Some above/above-right neighbours aren’t decoded yet, so the last available one is repeated.');
      }
    } else if (nLeft > 0) {
      for (; i < needed; i++) setA(i, leftRef(0));
      notes.push('There are no neighbours above, so the first pixel to the left stands in for them.');
    }
  }
  if (needAboveLeft) {
    const corner = nTop > 0 && nLeft > 0 ? aboveRef(-1) : nTop > 0 ? aboveRef(0) : nLeft > 0 ? leftRef(0) : fixed(base);
    setA(-1, corner);
    setL(-1, corner);
  }
  if (nTop === 0 && nLeft === 0) notes.push('There are no neighbours at all, so fixed mid-grey values are used.');

  if (kind === 1) {
    if (mode === DC_PRED) {
      const samples: S[] = [];
      if (nTop > 0) for (let i = 0; i < w; i++) samples.push(A(i));
      if (nLeft > 0) for (let i = 0; i < h; i++) samples.push(L(i));
      fill(samples.length ? alg.average(samples) : fixed(base));
    } else if (mode === SMOOTH_PRED || mode === SMOOTH_V_PRED || mode === SMOOTH_H_PRED) {
      const ww = SMOOTH_WEIGHTS.slice(w - 4);
      const wh = SMOOTH_WEIGHTS.slice(h - 4);
      const below = L(h - 1);
      const right = A(w - 1);
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          out[r * w + c] =
            mode === SMOOTH_PRED
              ? alg.lin([[A(c), wh[r]], [below, 256 - wh[r]], [L(r), ww[c]], [right, 256 - ww[c]]], 9)
              : mode === SMOOTH_V_PRED
                ? alg.lin([[A(c), wh[r]], [below, 256 - wh[r]]], 8)
                : alg.lin([[L(r), ww[c]], [right, 256 - ww[c]]], 8);
        }
      }
    } else if (mode === PAETH_PRED) {
      const tl = A(-1);
      result.paeth = new Uint8Array(w * h);
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          const l = L(r);
          const a = A(c);
          const b = a.v + l.v - tl.v;
          const pl = Math.abs(b - l.v);
          const pa = Math.abs(b - a.v);
          const ptl = Math.abs(b - tl.v);
          const which = pl <= pa && pl <= ptl ? 0 : pa <= ptl ? 1 : 2;
          result.paeth[r * w + c] = which;
          out[r * w + c] = which === 0 ? l : which === 1 ? a : tl;
        }
      }
    }
    return finish();
  }

  if (useFilterIntra) {
    // 4×2 patches, each from 7 neighbours, which can be earlier patches.
    const buf: S[][] = Array.from({ length: h + 1 }, () => new Array(w + 1));
    for (let r = 0; r < h; r++) buf[r + 1][0] = L(r);
    for (let c = 0; c <= w; c++) buf[0][c] = A(c - 1);
    const taps = FILTER_INTRA_TAPS[filterMode];
    for (let r = 1; r < h + 1; r += 2) {
      for (let c = 1; c < w + 1; c += 4) {
        const p = [buf[r - 1][c - 1], buf[r - 1][c], buf[r - 1][c + 1], buf[r - 1][c + 2], buf[r - 1][c + 3], buf[r][c - 1], buf[r + 1][c - 1]];
        for (let k = 0; k < 8; k++) {
          buf[r + (k >> 2)][c + (k & 3)] = alg.lin(p.map((s, j) => [s, taps[k][j]] as [S, number]), 4, true);
        }
      }
    }
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) out[r * w + c] = buf[r + 1][c + 1];
    return finish();
  }

  // Directional.
  let upAbove = 0;
  let upLeft = 0;
  if (t[o + T.EDGE_FILTER]) {
    const type = t[o + T.EDGE_TYPE];
    const needRight = angle < 90;
    const needBottom = angle > 180;
    if (angle !== 90 && angle !== 180) {
      if (needAbove && needLeft && w + h >= 24) {
        const s = alg.lin([[L(0), 5], [A(-1), 6], [A(0), 5]], 4);
        setA(-1, s);
        setL(-1, s);
      }
      const filterEdge = (get: (i: number) => S, set: (i: number, s: S) => void, size: number, strength: number) => {
        if (!strength) return;
        const k = EDGE_KERNELS[strength - 1];
        const edgeCopy = Array.from({ length: size }, (_, i) => get(i - 1));
        for (let i = 1; i < size; i++) {
          const terms: [S, number][] = [];
          for (let j = 0; j < 5; j++) terms.push([edgeCopy[Math.max(0, Math.min(size - 1, i - 2 + j))], k[j]]);
          set(i - 1, alg.lin(terms, 4));
        }
        notes.push(`The ${get === A ? 'above' : 'left'} edge is smoothed first (strength ${strength}).`);
      };
      if (needAbove && nTop > 0) {
        filterEdge(A, setA, nTop + 1 + (needRight ? h : 0), edgeFilterStrength(w, h, angle - 90, type));
      }
      if (needLeft && nLeft > 0) {
        filterEdge(L, setL, nLeft + 1 + (needBottom ? w : 0), edgeFilterStrength(h, w, angle - 180, type));
      }
    }
    const upsample = (get: (i: number) => S, set: (i: number, s: S) => void, size: number) => {
      const inp = [get(-1), get(-1)];
      for (let i = 0; i < size; i++) inp.push(get(i));
      inp.push(get(size - 1));
      set(-2, inp[0]);
      for (let i = 0; i < size; i++) {
        set(2 * i - 1, alg.lin([[inp[i], -1], [inp[i + 1], 9], [inp[i + 2], 9], [inp[i + 3], -1]], 4, true));
        set(2 * i, inp[i + 2]);
      }
    };
    upAbove = useEdgeUpsample(w, h, angle - 90, type) ? 1 : 0;
    if (needAbove && upAbove) {
      upsample(A, setA, w + (needRight ? h : 0));
      notes.push('The above edge is upsampled 2×, for finer angles on a small block.');
    }
    upLeft = useEdgeUpsample(h, w, angle - 180, type) ? 1 : 0;
    if (needLeft && upLeft) {
      upsample(L, setL, h + (needBottom ? w : 0));
      notes.push('The left edge is upsampled 2×, for finer angles on a small block.');
    }
  }

  const interp = (e: (i: number) => S, base: number, shift: number) => alg.lin([[e(base), 32 - shift], [e(base + 1), shift]], 5);
  if (angle > 0 && angle < 90) {
    const dx = DR_INTRA_DERIVATIVE[angle];
    const maxBase = (w + h - 1) << upAbove;
    const fracBits = 6 - upAbove;
    const inc = 1 << upAbove;
    for (let r = 0, xx = dx; r < h; r++, xx += dx) {
      let b = xx >> fracBits;
      const shift = ((xx << upAbove) & 0x3f) >> 1;
      for (let c = 0; c < w; c++, b += inc) out[r * w + c] = b < maxBase ? interp(A, b, shift) : A(maxBase);
    }
  } else if (angle > 90 && angle < 180) {
    const dx = DR_INTRA_DERIVATIVE[180 - angle];
    const dy = DR_INTRA_DERIVATIVE[angle - 90];
    const minBaseX = -(1 << upAbove);
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        let yy = r + 1;
        let xx = (c << 6) - yy * dx;
        const baseX = xx >> (6 - upAbove);
        if (baseX >= minBaseX) {
          out[r * w + c] = interp(A, baseX, ((xx * (1 << upAbove)) & 0x3f) >> 1);
        } else {
          xx = c + 1;
          yy = (r << 6) - xx * dy;
          out[r * w + c] = interp(L, yy >> (6 - upLeft), ((yy * (1 << upLeft)) & 0x3f) >> 1);
        }
      }
    }
  } else if (angle > 180 && angle < 270) {
    const dy = DR_INTRA_DERIVATIVE[270 - angle];
    const maxBase = (w + h - 1) << upLeft;
    const fracBits = 6 - upLeft;
    const inc = 1 << upLeft;
    for (let c = 0, yy = dy; c < w; c++, yy += dy) {
      let b = yy >> fracBits;
      const shift = ((yy << upLeft) & 0x3f) >> 1;
      for (let r = 0; r < h; r++, b += inc) out[r * w + c] = b < maxBase ? interp(L, b, shift) : L(maxBase);
    }
  } else if (angle === 90) {
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) out[r * w + c] = A(c);
  } else if (angle === 180) {
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) out[r * w + c] = L(r);
  }
  return finish();

  function finish(): IntraPrediction {
    // Chroma from luma: DC (above), plus α × the luma's detail.
    const blocks = trace.arrays[V.BLOCK];
    const bo = t[o + T.BLOCK] * W.BLOCK;
    if (plane > 0 && blocks[bo + B.UV_MODE] === UV_CFL_PRED) applyCfl(res, image, frame, result, out, blocks, bo, bitDepth);
    for (let i = 0; i < out.length; i++) result.predicted[i] = out[i].v;
    if (track) {
      const weights = new Float32Array(out.length * n);
      for (let i = 0; i < out.length; i++) weights.set(out[i].w!, i * n);
      result.weights = weights;
    }
    return result;
  }
}

function applyCfl(
  res: TraceResult,
  image: number,
  frame: number,
  p: IntraPrediction,
  out: S[],
  blocks: Int32Array,
  bo: number,
  bitDepth: number,
) {
  const trace = res.traces[image];
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const ssX = fr[F.SS_X];
  const ssY = fr[F.SS_Y];
  const luma = trace.frames[frame].stages[STAGE.RECON]?.[0];
  if (!luma) return;
  const [au, av] = cflAlphas(blocks[bo + B.CFL_SIGNS], blocks[bo + B.CFL_IDX]);
  const alphaQ3 = Math.round((p.plane === 1 ? au : av) * 8);
  // The luma area the chroma block covers, as stored: only what's inside the
  // frame (in 4×4 units), then padded by repeating the last column and row.
  const lx = p.x << ssX;
  const ly = p.y << ssY;
  const miW = fr[F.MI_COLS] * 4;
  const miH = fr[F.MI_ROWS] * 4;
  const storedW = Math.min(p.w, Math.max(1, (miW - lx) >> ssX));
  const storedH = Math.min(p.h, Math.max(1, (miH - ly) >> ssY));
  const px = (x: number, y: number) =>
    luma.data[Math.min(luma.height - 1, y) * luma.width + Math.min(luma.width - 1, x)];
  const q3 = new Int32Array(p.w * p.h);
  for (let r = 0; r < p.h; r++) {
    for (let c = 0; c < p.w; c++) {
      const sr = Math.min(r, storedH - 1);
      const sc = Math.min(c, storedW - 1);
      const x0 = lx + (sc << ssX);
      const y0 = ly + (sr << ssY);
      let v: number;
      if (ssX && ssY) v = (px(x0, y0) + px(x0 + 1, y0) + px(x0, y0 + 1) + px(x0 + 1, y0 + 1)) << 1;
      else if (ssX) v = (px(x0, y0) + px(x0 + 1, y0)) << 2;
      else v = px(x0, y0) << 3;
      q3[r * p.w + c] = v;
    }
  }
  const count = p.w * p.h;
  let sum = count >> 1;
  for (const v of q3) sum += v;
  const avg = sum >> Math.log2(count);
  const term = new Int32Array(count);
  const dc = new Int32Array(count);
  const max = (1 << bitDepth) - 1;
  for (let i = 0; i < count; i++) {
    dc[i] = out[i].v;
    const scaled = alphaQ3 * (q3[i] - avg);
    // ROUND_POWER_OF_TWO_SIGNED(scaled, 6)
    term[i] = scaled < 0 ? -((-scaled + 32) >> 6) : (scaled + 32) >> 6;
    out[i] = { v: Math.max(0, Math.min(max, out[i].v + term[i])), w: out[i].w };
  }
  p.cfl = { alphaQ3, dc, lumaQ3: q3, lumaAvgQ3: avg, term, luma: [lx, ly, p.w << ssX, p.h << ssY] };
}

/** The decoder's own prediction of a tx block, from the prediction snapshot. */
export function capturedPrediction(res: TraceResult, p: IntraPrediction): Int32Array | null {
  const trace = res.traces[p.image];
  const frame = trace.arrays[V.TXB][p.txb * W.TXB + T.FRAME];
  const plane = trace.frames[frame].stages[STAGE.PRED]?.[p.plane];
  if (!plane) return null;
  const out = new Int32Array(p.w * p.h).fill(-1);
  for (let r = 0; r < p.h && p.y + r < plane.height; r++) {
    for (let c = 0; c < p.w && p.x + c < plane.width; c++) {
      out[r * p.w + c] = plane.data[(p.y + r) * plane.width + p.x + c];
    }
  }
  return out;
}

/** Per source, the share of the block's prediction it accounts for (sums to 1). */
export function sourceShares(p: IntraPrediction): Float64Array {
  const n = p.sources.length;
  const shares = new Float64Array(n);
  if (!p.weights) return shares;
  const pixels = p.w * p.h;
  for (let i = 0; i < pixels; i++) for (let s = 0; s < n; s++) shares[s] += p.weights[i * n + s];
  let total = 0;
  for (const v of shares) total += Math.abs(v);
  if (total) for (let s = 0; s < n; s++) shares[s] /= total;
  return shares;
}
