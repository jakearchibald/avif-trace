/**
 * Inter prediction: a block predicted from a reference frame (in AVIF, an
 * earlier layer of a layered image), displaced by a motion vector, with
 * sub-pixel positions interpolated by a separable filter.
 */
import { BLOCK_H, BLOCK_W, REF_FRAMES } from '../decode/av1.ts';
import { B, F, STAGE, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

/** libaom's sub-pixel filters (filter.h): 16 phases (1/16 px) of 8 taps, summing to 128. */
export const SUBPEL_FILTERS = {
  regular8: [
    [0, 0, 0, 128, 0, 0, 0, 0],
    [0, 2, -6, 126, 8, -2, 0, 0],
    [0, 2, -10, 122, 18, -4, 0, 0],
    [0, 2, -12, 116, 28, -8, 2, 0],
    [0, 2, -14, 110, 38, -10, 2, 0],
    [0, 2, -14, 102, 48, -12, 2, 0],
    [0, 2, -16, 94, 58, -12, 2, 0],
    [0, 2, -14, 84, 66, -12, 2, 0],
    [0, 2, -14, 76, 76, -14, 2, 0],
    [0, 2, -12, 66, 84, -14, 2, 0],
    [0, 2, -12, 58, 94, -16, 2, 0],
    [0, 2, -12, 48, 102, -14, 2, 0],
    [0, 2, -10, 38, 110, -14, 2, 0],
    [0, 2, -8, 28, 116, -12, 2, 0],
    [0, 0, -4, 18, 122, -10, 2, 0],
    [0, 0, -2, 8, 126, -6, 2, 0],
  ],
  smooth8: [
    [0, 0, 0, 128, 0, 0, 0, 0],
    [0, 2, 28, 62, 34, 2, 0, 0],
    [0, 0, 26, 62, 36, 4, 0, 0],
    [0, 0, 22, 62, 40, 4, 0, 0],
    [0, 0, 20, 60, 42, 6, 0, 0],
    [0, 0, 18, 58, 44, 8, 0, 0],
    [0, 0, 16, 56, 46, 10, 0, 0],
    [0, -2, 16, 54, 48, 12, 0, 0],
    [0, -2, 14, 52, 52, 14, -2, 0],
    [0, 0, 12, 48, 54, 16, -2, 0],
    [0, 0, 10, 46, 56, 16, 0, 0],
    [0, 0, 8, 44, 58, 18, 0, 0],
    [0, 0, 6, 42, 60, 20, 0, 0],
    [0, 0, 4, 40, 62, 22, 0, 0],
    [0, 0, 4, 36, 62, 26, 0, 0],
    [0, 0, 2, 34, 62, 28, 2, 0],
  ],
  sharp8: [
    [0, 0, 0, 128, 0, 0, 0, 0],
    [-2, 2, -6, 126, 8, -2, 2, 0],
    [-2, 6, -12, 124, 16, -6, 4, -2],
    [-2, 8, -18, 120, 26, -10, 6, -2],
    [-4, 10, -22, 116, 38, -14, 6, -2],
    [-4, 10, -22, 108, 48, -18, 8, -2],
    [-4, 10, -24, 100, 60, -20, 8, -2],
    [-4, 10, -24, 90, 70, -22, 10, -2],
    [-4, 12, -24, 80, 80, -24, 12, -4],
    [-2, 10, -22, 70, 90, -24, 10, -4],
    [-2, 8, -20, 60, 100, -24, 10, -4],
    [-2, 8, -18, 48, 108, -22, 10, -4],
    [-2, 6, -14, 38, 116, -22, 10, -4],
    [-2, 6, -10, 26, 120, -18, 8, -2],
    [-2, 4, -6, 16, 124, -12, 6, -2],
    [0, 2, -2, 8, 126, -6, 2, -2],
  ],
  bilinear: [
    [0, 0, 0, 128, 0, 0, 0, 0],
    [0, 0, 0, 120, 8, 0, 0, 0],
    [0, 0, 0, 112, 16, 0, 0, 0],
    [0, 0, 0, 104, 24, 0, 0, 0],
    [0, 0, 0, 96, 32, 0, 0, 0],
    [0, 0, 0, 88, 40, 0, 0, 0],
    [0, 0, 0, 80, 48, 0, 0, 0],
    [0, 0, 0, 72, 56, 0, 0, 0],
    [0, 0, 0, 64, 64, 0, 0, 0],
    [0, 0, 0, 56, 72, 0, 0, 0],
    [0, 0, 0, 48, 80, 0, 0, 0],
    [0, 0, 0, 40, 88, 0, 0, 0],
    [0, 0, 0, 32, 96, 0, 0, 0],
    [0, 0, 0, 24, 104, 0, 0, 0],
    [0, 0, 0, 16, 112, 0, 0, 0],
    [0, 0, 0, 8, 120, 0, 0, 0],
  ],
  regular4: [
    [0, 0, 0, 128, 0, 0, 0, 0],
    [0, 0, -4, 126, 8, -2, 0, 0],
    [0, 0, -8, 122, 18, -4, 0, 0],
    [0, 0, -10, 116, 28, -6, 0, 0],
    [0, 0, -12, 110, 38, -8, 0, 0],
    [0, 0, -12, 102, 48, -10, 0, 0],
    [0, 0, -14, 94, 58, -10, 0, 0],
    [0, 0, -12, 84, 66, -10, 0, 0],
    [0, 0, -12, 76, 76, -12, 0, 0],
    [0, 0, -10, 66, 84, -12, 0, 0],
    [0, 0, -10, 58, 94, -14, 0, 0],
    [0, 0, -10, 48, 102, -12, 0, 0],
    [0, 0, -8, 38, 110, -12, 0, 0],
    [0, 0, -6, 28, 116, -10, 0, 0],
    [0, 0, -4, 18, 122, -8, 0, 0],
    [0, 0, -2, 8, 126, -4, 0, 0],
  ],
  smooth4: [
    [0, 0, 0, 128, 0, 0, 0, 0],
    [0, 0, 30, 62, 34, 2, 0, 0],
    [0, 0, 26, 62, 36, 4, 0, 0],
    [0, 0, 22, 62, 40, 4, 0, 0],
    [0, 0, 20, 60, 42, 6, 0, 0],
    [0, 0, 18, 58, 44, 8, 0, 0],
    [0, 0, 16, 56, 46, 10, 0, 0],
    [0, 0, 14, 54, 48, 12, 0, 0],
    [0, 0, 12, 52, 52, 12, 0, 0],
    [0, 0, 12, 48, 54, 14, 0, 0],
    [0, 0, 10, 46, 56, 16, 0, 0],
    [0, 0, 8, 44, 58, 18, 0, 0],
    [0, 0, 6, 42, 60, 20, 0, 0],
    [0, 0, 4, 40, 62, 22, 0, 0],
    [0, 0, 4, 36, 62, 26, 0, 0],
    [0, 0, 2, 34, 62, 30, 0, 0],
  ],
} as const;

/** The kernel libaom uses for a filter type (INTERP_FILTERS order) and block width: narrow blocks get 4 taps. */
export function filterKernel(type: number, width: number) {
  const f = SUBPEL_FILTERS;
  if (width <= 4) return [f.regular4, f.smooth4, f.regular4, f.bilinear][type] ?? f.regular4;
  return [f.regular8, f.smooth8, f.sharp8, f.bilinear][type] ?? f.regular8;
}

export interface InterRef {
  /** Which reference slot (LAST, GOLDEN, …) and the traced frame it points at. */
  name: string;
  frame: number;
  /** Motion vector in luma pixels. */
  dx: number;
  dy: number;
  /** The integer-pixel area the prediction is interpolated from (before the filter's extra taps), in the reference's pixels. */
  src: [number, number, number, number];
  /** Sub-pixel phases, in 1/16 px. */
  phaseX: number;
  phaseY: number;
  /** The reference is a different size, so the vector is scaled. */
  scaled: boolean;
}

export interface InterInfo {
  frame: number;
  dst: [number, number, number, number];
  refs: InterRef[];
  filterX: number;
  filterY: number;
  motionMode: number;
  compound: number;
  interintra: boolean;
}

/** The latest stage before `stage` that ran for a frame: what that stage's filter was applied to. */
export function stageBefore(res: TraceResult, image: number, frame: number, stage: number) {
  const stages = res.traces[image].frames[frame]?.stages ?? [];
  const order = [STAGE.RECON, STAGE.DEBLOCK_V, STAGE.DEBLOCK_H, STAGE.CDEF, STAGE.SUPERRES, STAGE.LR];
  for (let i = order.indexOf(stage as (typeof order)[number]) - 1; i > 0; i--) if (stages[order[i]]) return order[i];
  return STAGE.RECON;
}

/** The last stage a frame ran before it became a reference (film grain is never part of it). */
export function referenceStage(res: TraceResult, image: number, frame: number) {
  const stages = res.traces[image].frames[frame]?.stages ?? [];
  for (const s of [STAGE.LR, STAGE.SUPERRES, STAGE.CDEF, STAGE.DEBLOCK_H, STAGE.DEBLOCK_V]) if (stages[s]) return s;
  return STAGE.RECON;
}

export function interInfo(res: TraceResult, image: number, block: number): InterInfo | null {
  const trace = res.traces[image];
  const b = trace.arrays[V.BLOCK];
  const o = block * W.BLOCK;
  if (!b[o + B.IS_INTER] || b[o + B.INTRABC]) return null;
  const frame = b[o + B.FRAME];
  const f = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const x = b[o + B.MI_COL] * 4;
  const y = b[o + B.MI_ROW] * 4;
  const w = BLOCK_W[b[o + B.BSIZE]];
  const h = BLOCK_H[b[o + B.BSIZE]];
  const refs: InterRef[] = [];
  for (const k of [0, 1]) {
    const ref = b[o + (k ? B.REF1 : B.REF0)];
    // REF1 is NONE (-1) for single prediction, or INTRA (0) for inter-intra.
    if (ref < 1) continue;
    const rf = f[F.REFS + ref - 1];
    const mvRow = b[o + (k ? B.MV1_ROW : B.MV0_ROW)];
    const mvCol = b[o + (k ? B.MV1_COL : B.MV0_COL)];
    const rframe = trace.arrays[V.FRAME].subarray(rf * W.FRAME, (rf + 1) * W.FRAME);
    const sx = rf >= 0 ? rframe[F.WIDTH] / f[F.WIDTH] : 1;
    const sy = rf >= 0 ? rframe[F.HEIGHT] / f[F.HEIGHT] : 1;
    // Positions in 1/8 px, scaled to the reference if it's a different size.
    const px = (x * 8 + mvCol) * sx;
    const py = (y * 8 + mvRow) * sy;
    refs.push({
      name: REF_FRAMES[ref] ?? String(ref),
      frame: rf,
      dx: mvCol / 8,
      dy: mvRow / 8,
      src: [Math.floor(px / 8), Math.floor(py / 8), Math.max(1, Math.round(w * sx)), Math.max(1, Math.round(h * sy))],
      phaseX: Math.floor(px * 2) & 15,
      phaseY: Math.floor(py * 2) & 15,
      scaled: sx !== 1 || sy !== 1,
    });
  }
  const interp = b[o + B.INTERP];
  return {
    frame,
    dst: [x, y, w, h],
    refs,
    filterY: interp & 0xff,
    filterX: interp >> 8,
    motionMode: b[o + B.MOTION_MODE],
    compound: b[o + B.COMPOUND],
    interintra: b[o + B.INTERINTRA] >= 0,
  };
}

