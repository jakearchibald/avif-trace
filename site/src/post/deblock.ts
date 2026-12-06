/**
 * Deblocking: one line of pixels across a filtered edge, before and after,
 * and the tests (ported from libaom's loopfilter.c) that chose the filter.
 */
import { F, STAGE, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

export interface EdgeLine {
  plane: number;
  /** 0: a vertical edge (filtered across, left to right); 1: horizontal. */
  dir: number;
  /** Where the line crosses the edge: the first pixel after it (q0), in the plane's pixels. */
  x: number;
  y: number;
  /** libaom's filter length: 4, 6, 8 or 14 pixels read. */
  length: number;
  level: number;
  /** Pixels −8…+7 across the edge (p7…p0, q0…q7), before and after; null outside the plane. */
  before: (number | null)[];
  after: (number | null)[];
  limits: { limit: number; blimit: number; hevThresh: number; flatThresh: number };
  /** Which tests passed, and the filter they chose. */
  mask: boolean;
  flat: boolean;
  flat2: boolean;
  hev: boolean;
  taps: number;
}

const maps = new WeakMap<object, Map<string, Int32Array>>();

/** The luma edge segment (record index) at a pixel, for a direction; -1 if it wasn't filtered. */
export function edgeAt(res: TraceResult, image: number, frame: number, dir: number, x: number, y: number): number {
  const trace = res.traces[image];
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const w = fr[F.WIDTH];
  const h = fr[F.HEIGHT];
  const cols = Math.ceil(w / 4);
  const rows = Math.ceil(h / 4);
  let byTrace = maps.get(trace);
  if (!byTrace) maps.set(trace, (byTrace = new Map()));
  const key = `${frame}/${dir}`;
  let map = byTrace.get(key);
  if (!map) {
    map = new Int32Array(cols * rows).fill(-1);
    const e = trace.arrays[V.EDGE];
    for (let i = fr[V.EDGE] / W.EDGE; i < fr[F.ENDS + V.EDGE] / W.EDGE; i++) {
      const o = i * W.EDGE;
      if ((e[o] & 3) !== 0 || e[o] >> 2 !== dir) continue;
      const c = e[o + 1] >> 2;
      const r = e[o + 2] >> 2;
      if (c < cols && r < rows) map[r * cols + c] = i;
    }
    byTrace.set(key, map);
  }
  // Snap to the nearest edge across the direction of filtering.
  const cx = dir === 0 ? Math.round(x / 4) : Math.floor(x / 4);
  const cy = dir === 1 ? Math.round(y / 4) : Math.floor(y / 4);
  if (cx < 0 || cy < 0 || cx >= cols || cy >= rows) return -1;
  return map[cy * cols + cx];
}

export function edgeLine(res: TraceResult, image: number, frame: number, index: number, along: number): EdgeLine | null {
  const trace = res.traces[image];
  const e = trace.arrays[V.EDGE];
  const o = index * W.EDGE;
  const plane = e[o] & 3;
  const dir = e[o] >> 2;
  const length = e[o + 3] & 0xff;
  const level = e[o + 3] >> 8;
  const x = e[o + 1] + (dir === 1 ? along : 0);
  const y = e[o + 2] + (dir === 0 ? along : 0);
  const stages = trace.frames[frame].stages;
  const a = stages[dir === 0 ? STAGE.RECON : STAGE.DEBLOCK_V]?.[plane];
  const b = stages[dir === 0 ? STAGE.DEBLOCK_V : STAGE.DEBLOCK_H]?.[plane];
  if (!a || !b) return null;
  const read = (pl: typeof a, k: number) => {
    const px = dir === 0 ? x + k : x;
    const py = dir === 1 ? y + k : y;
    return px < 0 || py < 0 || px >= pl.width || py >= pl.height ? null : pl.data[py * pl.width + px];
  };
  const before = Array.from({ length: 16 }, (_, i) => read(a, i - 8));
  const after = Array.from({ length: 16 }, (_, i) => read(b, i - 8));

  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const bd = fr[F.BIT_DEPTH] || 8;
  const sharp = fr[F.LF_SHARPNESS];
  // av1_loop_filter_init / update_sharpness.
  let inside = level >> ((sharp > 0 ? 1 : 0) + (sharp > 4 ? 1 : 0));
  if (sharp > 0) inside = Math.min(inside, 9 - sharp);
  inside = Math.max(1, inside);
  const s = 1 << (bd - 8);
  const limits = { limit: inside * s, blimit: (2 * (level + 2) + inside) * s, hevThresh: (level >> 4) * s, flatThresh: s };

  const p = (i: number) => before[7 - i] ?? before[8] ?? 0;
  const q = (i: number) => before[8 + i] ?? before[7] ?? 0;
  const d = (u: number, v: number) => Math.abs(u - v);
  const edgeOk = d(p(0), q(0)) * 2 + Math.floor(d(p(1), q(1)) / 2) <= limits.blimit;
  const inner = (n: number) => {
    for (let i = 1; i < n; i++) if (d(p(i), p(i - 1)) > limits.limit || d(q(i), q(i - 1)) > limits.limit) return false;
    return true;
  };
  const flatOver = (from: number, to: number) => {
    for (let i = from; i <= to; i++) if (d(p(i), p(0)) > limits.flatThresh || d(q(i), q(0)) > limits.flatThresh) return false;
    return true;
  };
  // Filter length 4 reads p1…q1, 6 reads p2…q2, and 8 and 14 read p3…q3 for the mask.
  const reach = length === 4 ? 2 : length === 6 ? 3 : 4;
  const mask = edgeOk && inner(reach);
  const flat = length > 4 && flatOver(1, reach - 1);
  const flat2 = length === 14 && flatOver(4, 6);
  const hev = d(p(1), p(0)) > limits.hevThresh || d(q(1), q(0)) > limits.hevThresh;
  // Taps of the smoothing filter used: 13 (14), 7 (8), 5 (6), else the narrow filter.
  const taps = !mask ? 0 : flat2 && flat ? 13 : flat ? (length === 6 ? 5 : 7) : 4;
  return { plane, dir, x, y, length, level, before, after, limits, mask, flat, flat2, hev, taps };
}

/** A default edge for a filter row: the luma one with the biggest change. */
export function busiestEdge(res: TraceResult, image: number, frame: number, dir: number, y0: number, y1: number) {
  const trace = res.traces[image];
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const e = trace.arrays[V.EDGE];
  const stages = trace.frames[frame].stages;
  const a = stages[dir === 0 ? STAGE.RECON : STAGE.DEBLOCK_V]?.[0];
  const b = stages[dir === 0 ? STAGE.DEBLOCK_V : STAGE.DEBLOCK_H]?.[0];
  if (!a || !b) return -1;
  let best = -1;
  let bestChange = 0;
  for (let i = fr[V.EDGE] / W.EDGE; i < fr[F.ENDS + V.EDGE] / W.EDGE; i++) {
    const o = i * W.EDGE;
    if ((e[o] & 3) !== 0 || e[o] >> 2 !== dir || e[o + 2] < y0 || e[o + 2] >= y1) continue;
    const x = e[o + 1];
    const y = e[o + 2];
    let change = 0;
    for (let k = -3; k < 3; k++) {
      const at = dir === 0 ? y * a.width + x + k : (y + k) * a.width + x;
      if (at >= 0 && at < a.data.length) change += Math.abs(b.data[at] - a.data[at]);
    }
    if (change > bestChange) {
      bestChange = change;
      best = i;
    }
  }
  return best;
}
