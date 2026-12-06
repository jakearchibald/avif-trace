/**
 * Which views and overlays can show anything for a file, so the rest can be
 * disabled: a still with no inter blocks has no vectors, an image without
 * CDEF has nothing for the CDEF overlay, and so on.
 */
import { B, F, STAGE, V, W } from './decode/trace-layout.ts';
import type { TraceResult } from './decode/trace-protocol.ts';
import type { OverlayId, PlaneView } from './state.ts';

/** For each unavailable button, why. */
export interface Unavailable {
  overlays: Map<OverlayId, string>;
  views: Map<PlaneView, string>;
}

const cache = new WeakMap<TraceResult, Unavailable>();

export function unavailable(res: TraceResult): Unavailable {
  const cached = cache.get(res);
  if (cached) return cached;
  let vectors = false;
  let palette = false;
  let chroma = false;
  let tiles = false;
  const ran = new Set<number>();
  res.traces.forEach((trace, image) => {
    const blocks = trace.arrays[V.BLOCK];
    for (let o = 0; o < blocks.length; o += W.BLOCK) {
      if (blocks[o + B.IS_INTER] || blocks[o + B.INTRABC]) vectors = true;
      if (blocks[o + B.PAL_Y] || blocks[o + B.PAL_UV]) palette = true;
    }
    const fr = trace.arrays[V.FRAME];
    for (let o = 0; o < fr.length; o += W.FRAME) {
      if (fr[o + F.TILE_COLS] * fr[o + F.TILE_ROWS] > 1) tiles = true;
    }
    for (const ft of res.timeline.sections[image]?.frames ?? []) {
      if (!ft) continue;
      if (ft.planes > 1) chroma = true;
      for (const [st, range] of Object.entries(ft.filterSteps)) if (range && range[1] > range[0]) ran.add(Number(st));
    }
  });

  const overlays = new Map<OverlayId, string>();
  if (!vectors) overlays.set('vectors', 'No blocks in this file use motion vectors or block copies');
  if (!ran.has(STAGE.DEBLOCK_V) && !ran.has(STAGE.DEBLOCK_H)) overlays.set('deblock', 'Deblocking is off in this file');
  if (!ran.has(STAGE.CDEF)) overlays.set('cdef', 'CDEF is off in this file');
  if (!ran.has(STAGE.LR)) overlays.set('lr', 'Loop restoration is off in this file');
  if (!tiles) overlays.set('tiles', 'Each image in this file is a single tile');
  const views = new Map<PlaneView, string>();
  if (!palette) views.set('palette', 'No blocks in this file use a palette');
  if (!chroma) {
    views.set('u', 'This file is monochrome: it has no chroma');
    views.set('v', 'This file is monochrome: it has no chroma');
  }
  if (!ran.size) views.set('diff', 'No filters run in this file');
  const result = { overlays, views };
  cache.set(res, result);
  return result;
}

/** Whether a view (including combinations like 'y-u') can be shown. */
export function viewAvailable(u: Unavailable, view: PlaneView) {
  return (view.split('-') as PlaneView[]).every((p) => !u.views.has(p));
}
