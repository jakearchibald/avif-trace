/**
 * Per-step lookups for the prediction panels and viewer marks: intra
 * predictions (cached, as they're rebuilt as you scrub) and block-copy marks.
 */
import type { TraceResult } from '../decode/trace-protocol.ts';
import type { FrameDraw } from '../render/scene.ts';
import { type IntraPrediction, intraPrediction, sourceShares } from './intra.ts';
import { blockCopy, blockOfStep } from './intrabc.ts';
import type { Mark } from '../render/renderer.ts';

const cache = new Map<string, { res: TraceResult; p: IntraPrediction | null; shares: Float64Array | null }>();

export function predictionFor(res: TraceResult, image: number, txb: number) {
  const key = `${image}/${txb}`;
  const hit = cache.get(key);
  if (hit && hit.res === res) return hit;
  const p = intraPrediction(res, image, txb);
  const entry = { res, p, shares: p?.weights ? sourceShares(p) : null };
  cache.set(key, entry);
  if (cache.size > 24) cache.delete(cache.keys().next().value!);
  return entry;
}

function packRgba(r: number, g: number, b: number, a: number) {
  return ((Math.round(a * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

const PINK = (a: number) => packRgba(255, 64, 160, a);

/**
 * Marks for an intra block copy: the source area, the destination, and an
 * arrow from one to the other.
 */
function copyMarks(res: TraceResult, image: number, block: number, draws: FrameDraw[]): Mark[] {
  const c = blockCopy(res, image, block);
  const draw = draws.find((d) => d.image === image);
  if (!c || !draw) return [];
  const sx = draw.size[0] / draw.ft.width;
  const sy = draw.size[1] / draw.ft.height;
  const X = (x: number) => draw.offset[0] + x * sx;
  const Y = (y: number) => draw.offset[1] + y * sy;
  const [x, y, w, h] = c.dst;
  const [ax, ay] = c.src;
  const marks: Mark[] = [
    { r: [X(ax), Y(ay), X(ax + w), Y(ay + h)], colour: PINK(0.12) },
    { r: [X(ax), Y(ay), X(ax + w), Y(ay + h)], colour: PINK(1), kind: 'outline', width: 2 },
    { r: [X(x), Y(y), X(x + w), Y(y + h)], colour: PINK(1), kind: 'outline', width: 1 },
  ];
  // The arrow, from the source's centre to the destination's.
  const x0 = X(ax + w / 2);
  const y0 = Y(ay + h / 2);
  const x1 = X(x + w / 2);
  const y1 = Y(y + h / 2);
  const len = Math.hypot(x1 - x0, y1 - y0);
  if (len > 1) {
    marks.push({ r: [x0, y0, x1, y1], colour: PINK(0.95), kind: 'line', width: 2 });
    const ux = (x1 - x0) / len;
    const uy = (y1 - y0) / len;
    const head = Math.min(len * 0.3, Math.max(3, Math.min(w * sx, h * sy) * 0.35));
    for (const side of [1, -1]) {
      const hx = x1 - ux * head - uy * head * 0.6 * side;
      const hy = y1 - uy * head + ux * head * 0.6 * side;
      marks.push({ r: [x1, y1, hx, hy], colour: PINK(0.95), kind: 'line', width: 2 });
    }
  }
  return marks;
}

/** Copy marks for whatever block the step is about, if it's an intra block copy. */
export function copyMarksAt(res: TraceResult, step: number, draws: FrameDraw[]): Mark[] {
  const at = blockOfStep(res, step);
  return at ? copyMarks(res, at.image, at.block, draws) : [];
}
