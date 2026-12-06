/**
 * CDEF (the constrained directional enhancement filter): each 8×8 luma block
 * finds its dominant direction, then is smoothed along it (primary taps) and,
 * more gently, across it (secondary taps), ignoring differences big enough to
 * be real edges.
 */
import { CDEF_BLK, CDEF_FB, F, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

/** libaom's cdef_directions: the [dy, dx] of the two primary taps on one side, per direction. */
export const CDEF_DIRECTIONS: [number, number][][] = [
  [[-1, 1], [-2, 2]],
  [[0, 1], [-1, 2]],
  [[0, 1], [0, 2]],
  [[0, 1], [1, 2]],
  [[1, 1], [2, 2]],
  [[1, 0], [2, 1]],
  [[1, 0], [2, 0]],
  [[1, 0], [2, -1]],
];

/** Each direction's angle in degrees, anticlockwise from horizontal (to the right). */
export const CDEF_ANGLES = [45, 22.5, 0, -22.5, -45, -67.5, -90, -112.5];

export interface CdefBlock {
  /** The 8×8 block's position, in luma pixels. */
  x: number;
  y: number;
  dir: number;
  variance: number;
  strengthIndex: number;
  /** Coded strengths, and the primary strength after adjusting for the block's variance. */
  pri: number;
  sec: number;
  adjustedPri: number;
  damping: number;
}

const maps = new WeakMap<object, Map<number, Int32Array>>();

function frameRange(res: TraceResult, image: number, frame: number) {
  const fr = res.traces[image].arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  return { fr, start: fr[V.CDEF_FB] / W.CDEF_FB, end: fr[F.ENDS + V.CDEF_FB] / W.CDEF_FB };
}

/** Per 8×8 block of a frame, its filter block record (or -1 where CDEF was skipped). */
function blockMap(res: TraceResult, image: number, frame: number) {
  const trace = res.traces[image];
  let byTrace = maps.get(trace);
  if (!byTrace) maps.set(trace, (byTrace = new Map()));
  let map = byTrace.get(frame);
  if (map) return map;
  const { fr, start, end } = frameRange(res, image, frame);
  const cols = Math.ceil(fr[F.WIDTH] / 8);
  const rows = Math.ceil(fr[F.HEIGHT] / 8);
  map = new Int32Array(cols * rows).fill(-1);
  const fb = trace.arrays[V.CDEF_FB];
  const blk = trace.arrays[V.CDEF_BLK];
  for (let i = start; i < end; i++) {
    const o = i * W.CDEF_FB;
    for (let k = fb[o + CDEF_FB.BLK_START]; k < fb[o + CDEF_FB.BLK_START] + fb[o + CDEF_FB.BLK_COUNT]; k++) {
      const r = blk[k * W.CDEF_BLK + CDEF_BLK.BY8];
      const c = blk[k * W.CDEF_BLK + CDEF_BLK.BX8];
      if (r < rows && c < cols) map[r * cols + c] = k;
    }
  }
  byTrace.set(frame, map);
  return map;
}

/** libaom's adjust_strength: flat blocks (low variance) get a weaker primary filter. */
function adjustStrength(strength: number, variance: number) {
  const i = variance >> 6 ? Math.min(Math.floor(Math.log2(variance >> 6)), 12) : 0;
  return variance ? (strength * (4 + i) + 8) >> 4 : 0;
}

export function cdefBlockAt(res: TraceResult, image: number, frame: number, x: number, y: number): CdefBlock | null {
  const trace = res.traces[image];
  const { fr, start, end } = frameRange(res, image, frame);
  const cols = Math.ceil(fr[F.WIDTH] / 8);
  const c = Math.floor(x / 8);
  const r = Math.floor(y / 8);
  if (c < 0 || r < 0 || c >= cols || r >= Math.ceil(fr[F.HEIGHT] / 8)) return null;
  const k = blockMap(res, image, frame)[r * cols + c];
  if (k < 0) return null;
  const fb = trace.arrays[V.CDEF_FB];
  // The filter block (64×64) the 8×8 block is in.
  let o = -1;
  for (let i = start; i < end; i++) {
    const q = i * W.CDEF_FB;
    if (k >= fb[q + CDEF_FB.BLK_START] && k < fb[q + CDEF_FB.BLK_START] + fb[q + CDEF_FB.BLK_COUNT]) o = q;
  }
  if (o < 0) return null;
  const blk = trace.arrays[V.CDEF_BLK];
  const variance = blk[k * W.CDEF_BLK + CDEF_BLK.VAR];
  const pri = fb[o + CDEF_FB.Y_PRI];
  return {
    x: c * 8,
    y: r * 8,
    dir: blk[k * W.CDEF_BLK + CDEF_BLK.DIR],
    variance,
    strengthIndex: fb[o + CDEF_FB.STRENGTH_IDX],
    pri,
    sec: fb[o + CDEF_FB.Y_SEC],
    adjustedPri: adjustStrength(pri, variance),
    damping: fr[F.CDEF_DAMPING],
  };
}

/** A default block for a filter row (luma rows y0–y1): the first filtered one with the strongest filter. */
export function strongestCdefBlock(res: TraceResult, image: number, frame: number, y0: number, y1: number) {
  const fr = frameRange(res, image, frame).fr;
  let best: CdefBlock | null = null;
  for (let y = y0; y < Math.min(y1, fr[F.HEIGHT]); y += 8) {
    for (let x = 0; x < fr[F.WIDTH]; x += 8) {
      const b = cdefBlockAt(res, image, frame, x, y);
      if (b && (!best || b.adjustedPri + b.sec > best.adjustedPri + best.sec)) best = b;
    }
  }
  return best;
}
