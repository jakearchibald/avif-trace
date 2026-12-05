/**
 * Intra block copy: a block predicted by copying an earlier, already-decoded
 * area of the same frame, given by a block vector.
 */
import { BLOCK_H, BLOCK_W } from '../decode/av1.ts';
import { B, F, STAGE, T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { blockMap } from '../inspect.ts';
import { stepMaps } from '../render/overlays.ts';
import { colourInfo, yuvToRgb } from '../render/colour.ts';
import { StepKind } from '../timeline.ts';

export interface BlockCopy {
  image: number;
  frame: number;
  block: number;
  /** Destination and source, in luma pixels: x, y, w, h. */
  dst: [number, number, number, number];
  src: [number, number, number, number];
  /** The block vector, in luma pixels. */
  dx: number;
  dy: number;
  /** Earlier blocks the source overlaps, with the step each was decoded at, most-overlapped first. */
  sources: { block: number; step: number; overlap: number }[];
}

/** The block a step is about (its mode info, prediction, or a tx block's residual). */
export function blockOfStep(res: TraceResult, step: number): { image: number; block: number } | null {
  const tl = res.timeline;
  const image = tl.image[step];
  if (image === 255) return null;
  const kind = tl.kind[step];
  if (kind === StepKind.Block || kind === StepKind.PredInter) return { image, block: tl.ref[step] };
  if (kind === StepKind.PredIntra || kind === StepKind.Residual) {
    return { image, block: res.traces[image].arrays[V.TXB][tl.ref[step] * W.TXB + T.BLOCK] };
  }
  return null;
}

export function blockCopy(res: TraceResult, image: number, block: number): BlockCopy | null {
  const trace = res.traces[image];
  const b = trace.arrays[V.BLOCK];
  const o = block * W.BLOCK;
  if (!b[o + B.INTRABC]) return null;
  const frame = b[o + B.FRAME];
  const ft = res.timeline.sections[image].frames[frame];
  const x = b[o + B.MI_COL] * 4;
  const y = b[o + B.MI_ROW] * 4;
  const w = BLOCK_W[b[o + B.BSIZE]];
  const h = BLOCK_H[b[o + B.BSIZE]];
  // Block vectors are whole pixels, stored in ⅛ pixels like motion vectors.
  const dx = b[o + B.MV0_COL] / 8;
  const dy = b[o + B.MV0_ROW] / 8;
  const src: [number, number, number, number] = [x + dx, y + dy, w, h];

  const sources: BlockCopy['sources'] = [];
  if (ft) {
    const { map, cols, rows } = blockMap(res, ft);
    const counts = new Map<number, number>();
    for (let cy = Math.max(0, Math.floor(src[1] / 4)); cy < Math.min(rows, Math.ceil((src[1] + h) / 4)); cy++) {
      for (let cx = Math.max(0, Math.floor(src[0] / 4)); cx < Math.min(cols, Math.ceil((src[0] + w) / 4)); cx++) {
        const k = map[cy * cols + cx];
        if (k >= 0) counts.set(k, (counts.get(k) ?? 0) + 16);
      }
    }
    const { blockStep } = stepMaps(res, image);
    for (const [k, area] of counts) sources.push({ block: k, step: blockStep[k], overlap: area / (w * h) });
    sources.sort((a, b) => b.overlap - a.overlap);
  }
  return { image, frame, block, dst: [x, y, w, h], src, dx, dy, sources };
}

/** RGBA pixels of an area of a stage snapshot (luma coordinates), for small previews. */
export function stagePixels(
  res: TraceResult,
  image: number,
  frame: number,
  stage: number,
  [x, y, w, h]: [number, number, number, number],
): ImageData | null {
  const trace = res.traces[image];
  const planes = trace.frames[frame].stages[stage];
  if (!planes?.[0]) return null;
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const ssX = fr[F.SS_X];
  const ssY = fr[F.SS_Y];
  const info = colourInfo(res);
  const { rows, range, identity, ycgco } = yuvToRgb(info);
  const max = (1 << info.bitDepth) - 1;
  const out = new ImageData(w, h);
  const at = (p: number, px: number, py: number) => {
    const pl = planes[p];
    if (!pl) return max / 2;
    const cx = Math.max(0, Math.min(pl.width - 1, p ? px >> ssX : px));
    const cy = Math.max(0, Math.min(pl.height - 1, p ? py >> ssY : py));
    return pl.data[cy * pl.width + cx];
  };
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const yv = at(0, x + c, y + r) / max;
      let rgb: number[];
      if (planes.length < 3) {
        rgb = [yv, yv, yv].map((v) => v * range[0] + range[1]);
      } else {
        const u = at(1, x + c, y + r) / max;
        const v = at(2, x + c, y + r) / max;
        if (identity) rgb = [v, yv, u];
        else {
          const Y = yv * range[0] + range[1];
          const U = u * range[2] + range[3];
          const Vv = v * range[2] + range[3];
          rgb = ycgco
            ? [Y - U + Vv, Y + U, Y - U - Vv]
            : rows.map((row) => row[0] * Y + row[1] * U + row[2] * Vv);
        }
      }
      const i = (r * w + c) * 4;
      for (let k = 0; k < 3; k++) out.data[i + k] = Math.round(Math.max(0, Math.min(1, rgb[k])) * 255);
      out.data[i + 3] = 255;
    }
  }
  return out;
}

/** Whether the copy (the captured prediction) equals the source pixels, in luma. */
export function copyMatches(res: TraceResult, c: BlockCopy): boolean | null {
  const stages = res.traces[c.image].frames[c.frame].stages;
  const pred = stages[STAGE.PRED]?.[0];
  const recon = stages[STAGE.RECON]?.[0];
  if (!pred || !recon) return null;
  const [x, y, w, h] = c.dst;
  for (let r = 0; r < h && y + r < pred.height; r++) {
    for (let k = 0; k < w && x + k < pred.width; k++) {
      const sx = c.src[0] + k;
      const sy = c.src[1] + r;
      if (sx < 0 || sy < 0 || sx >= recon.width || sy >= recon.height) continue;
      if (pred.data[(y + r) * pred.width + x + k] !== recon.data[sy * recon.width + sx]) return false;
    }
  }
  return true;
}
