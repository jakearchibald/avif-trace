/** The intra prediction a step is about, if any, with a small cache (it's needed every frame while scrubbing). */
import { T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import type { FrameDraw } from '../render/scene.ts';
import { StepKind } from '../timeline.ts';
import { type IntraPrediction, intraPrediction, sourceShares } from './intra.ts';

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

/** The intra tx block a step is about (its prediction or residual), or null. */
export function intraTxbAt(res: TraceResult, step: number): { image: number; txb: number } | null {
  const tl = res.timeline;
  const kind = tl.kind[step];
  if (kind !== StepKind.PredIntra && kind !== StepKind.Residual) return null;
  const image = tl.image[step];
  const txb = tl.ref[step];
  const t = res.traces[image].arrays[V.TXB];
  if (t[txb * W.TXB + T.IS_INTER] || !t[txb * W.TXB + T.INTRA_KIND]) return null;
  return { image, txb };
}

type Rect = [number, number, number, number];

/**
 * Marks for the viewer: each source pixel, shaded by its share of the
 * prediction, and for CFL the luma area it reads.
 */
export function sourceMarks(res: TraceResult, step: number, draws: FrameDraw[]): { r: Rect; colour: number }[] {
  const at = intraTxbAt(res, step);
  if (!at) return [];
  const { p, shares } = predictionFor(res, at.image, at.txb);
  if (!p || !shares) return [];
  const draw = draws.find((d) => d.image === at.image);
  if (!draw) return [];
  const ft = draw.ft;
  const sx = draw.size[0] / ft.width;
  const sy = draw.size[1] / ft.height;
  const px = p.plane ? 1 << ft.ssX : 1;
  const py = p.plane ? 1 << ft.ssY : 1;
  const place = (x0: number, y0: number, x1: number, y1: number): Rect => [
    draw.offset[0] + x0 * sx,
    draw.offset[1] + y0 * sy,
    draw.offset[0] + x1 * sx,
    draw.offset[1] + y1 * sy,
  ];
  const marks: { r: Rect; colour: number }[] = [];
  let max = 0;
  for (let i = 1; i < shares.length; i++) max = Math.max(max, Math.abs(shares[i]));
  p.sources.forEach((s, i) => {
    if (s.kind === 'fixed' || !max) return;
    const share = shares[i];
    if (Math.abs(share) < 1e-6) return;
    const a = 0.2 + 0.8 * (Math.abs(share) / max);
    // Negative weights (from sharpening taps) in orange, positive in cyan.
    const colour = share > 0 ? packRgba(0, 220, 255, a) : packRgba(255, 140, 0, a);
    marks.push({ r: place(s.x * px, s.y * py, (s.x + 1) * px, (s.y + 1) * py), colour });
  });
  if (p.cfl) {
    const [lx, ly, lw, lh] = p.cfl.luma;
    marks.push({ r: place(lx, ly, lx + lw, ly + lh), colour: packRgba(255, 60, 200, 0.25) });
  }
  return marks;
}

function packRgba(r: number, g: number, b: number, a: number) {
  return ((Math.round(a * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
}
