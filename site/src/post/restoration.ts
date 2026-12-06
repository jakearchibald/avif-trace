/**
 * Loop restoration: per unit (a square of 64–256 pixels), either a Wiener
 * filter (a separable 7-tap filter whose taps are coded) or the self-guided
 * filter (two edge-preserving box filters, blended by coded weights).
 */
import { F, LR_INFO, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

/** libaom's av1_sgr_params: the two box filters' radii and noise parameters, per coded set. */
const SGR_PARAMS: [number, number][] = [
  [2, 1], [2, 1], [2, 1], [2, 1], [2, 1], [2, 1], [2, 1], [2, 1], [2, 1], [2, 1],
  [0, 1], [0, 1], [0, 1], [0, 1], [2, 0], [2, 0],
];

export interface RestorationUnit {
  plane: number;
  unit: number;
  /** Luma pixels: x, y, w, h. */
  rect: [number, number, number, number];
  /** 0 none, 1 Wiener, 2 self-guided (RESTORATION_TYPES order, without SWITCHABLE). */
  type: number;
  /** Wiener: the full 7 taps each way, out of 128. */
  vertical: number[];
  horizontal: number[];
  /** Self-guided: the radii of its two filters (0 when unused) and their weights, out of 128. */
  radii: [number, number];
  weights: [number, number];
  paramSet: number;
}

export function restorationUnitAt(res: TraceResult, image: number, frame: number, x: number, y: number): RestorationUnit | null {
  const trace = res.traces[image];
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const size = fr[F.LR_UNIT_SIZE];
  const cols = fr[F.LR_HORZ_UNITS];
  const rows = fr[F.LR_VERT_UNITS];
  if (!size || !cols || !rows) return null;
  // The last unit in each direction takes the remainder, so clamp.
  const c = Math.min(cols - 1, Math.floor(x / size));
  const r = Math.min(rows - 1, Math.floor(y / size));
  const unit = r * cols + c;
  const info = trace.arrays[V.LR_INFO];
  for (let i = 0; i < info.length; i += W.LR_INFO) {
    if (info[i + LR_INFO.FRAME] !== frame || info[i + LR_INFO.PLANE] !== 0 || info[i + LR_INFO.UNIT] !== unit) continue;
    const vertical = Array.from(info.subarray(i + LR_INFO.V, i + LR_INFO.V + 7));
    const horizontal = Array.from(info.subarray(i + LR_INFO.H, i + LR_INFO.H + 7));
    // The centre tap is stored without its implicit +128.
    vertical[3] += 128;
    horizontal[3] += 128;
    const paramSet = info[i + LR_INFO.EP];
    const radii = SGR_PARAMS[paramSet] ?? [0, 0];
    const xqd = [info[i + LR_INFO.XQD0], info[i + LR_INFO.XQD1]];
    // av1_decode_xq.
    const weights: [number, number] =
      radii[0] === 0 ? [0, 128 - xqd[1]] : radii[1] === 0 ? [xqd[0], 0] : [xqd[0], 128 - xqd[0] - xqd[1]];
    const w = c === cols - 1 ? fr[F.WIDTH] - c * size : size;
    const h = r === rows - 1 ? fr[F.HEIGHT] - r * size : size;
    return { plane: 0, unit, rect: [c * size, r * size, w, h], type: info[i + LR_INFO.TYPE], vertical, horizontal, radii, weights, paramSet };
  }
  return null;
}
