/**
 * Works out what to draw for a given step: which frames, from which stage
 * snapshots, and the image geometry (grid placement, clap/irot/imir).
 */
import type { AvifImage } from '../container/avif.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { BLOCK_H, BLOCK_W } from '../decode/av1.ts';
import { B, STAGE, T, W, V } from '../decode/trace-layout.ts';
import { type FrameTimeline, StepKind } from '../timeline.ts';

export type Affine = [number, number, number, number, number, number]; // x' = a x + b y + c; y' = d x + e y + f

export const IDENTITY: Affine = [1, 0, 0, 0, 1, 0];

export function compose(m: Affine, n: Affine): Affine {
  // m ∘ n: apply n first, then m.
  return [
    m[0] * n[0] + m[1] * n[3],
    m[0] * n[1] + m[1] * n[4],
    m[0] * n[2] + m[1] * n[5] + m[2],
    m[3] * n[0] + m[4] * n[3],
    m[3] * n[1] + m[4] * n[4],
    m[3] * n[2] + m[4] * n[5] + m[5],
  ];
}

export function invert(m: Affine): Affine {
  const det = m[0] * m[4] - m[1] * m[3];
  const a = m[4] / det;
  const b = -m[1] / det;
  const d = -m[3] / det;
  const e = m[0] / det;
  return [a, b, -(a * m[2] + b * m[5]), d, e, -(d * m[2] + e * m[5])];
}

export function apply(m: Affine, x: number, y: number): [number, number] {
  return [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];
}

export interface Geometry {
  /** Decoded (grid-composed) image size. */
  decodedSize: [number, number];
  /** Decoded → display, with the transforms applied so far. */
  decToDisp: Affine;
  displaySize: [number, number];
  /** Decoded → final (all transforms). */
  decToFinal: Affine;
  finalSize: [number, number];
}

export type Transform = { op: 'clap' | 'irot' | 'imir'; m: Affine; size: [number, number] };

export function transforms(avif: AvifImage, size: [number, number]): Transform[] {
  const out: Transform[] = [];
  let [w, h] = size;
  const clap = avif.props.clap;
  if (clap && clap.widthD && clap.heightD && clap.horizOffD && clap.vertOffD) {
    const cw = Math.round(clap.widthN / clap.widthD);
    const ch = Math.round(clap.heightN / clap.heightD);
    const x0 = Math.round((w - cw) / 2 + clap.horizOffN / clap.horizOffD);
    const y0 = Math.round((h - ch) / 2 + clap.vertOffN / clap.vertOffD);
    w = cw;
    h = ch;
    out.push({ op: 'clap', m: [1, 0, -x0, 0, 1, -y0], size: [w, h] });
  }
  const rot = avif.props.irot;
  if (rot) {
    // Anti-clockwise by 90° × rot.
    const m: Affine = rot === 1 ? [0, 1, 0, -1, 0, w] : rot === 2 ? [-1, 0, w, 0, -1, h] : [0, -1, h, 1, 0, 0];
    if (rot !== 2) [w, h] = [h, w];
    out.push({ op: 'irot', m, size: [w, h] });
  }
  if (avif.props.imir !== undefined) {
    const m: Affine = avif.props.imir === 1 ? [-1, 0, w, 0, 1, 0] : [1, 0, 0, 0, -1, h];
    out.push({ op: 'imir', m, size: [w, h] });
  }
  return out;
}

export function geometry(res: TraceResult, step: number): Geometry {
  const { avif, timeline: tl } = res;
  const decodedSize = decodedImageSize(res);
  const list = transforms(avif, decodedSize);
  // Transforms apply once their compose step is reached.
  const composeIndex =
    tl.kind[step] === StepKind.Compose ? tl.ref[step] : step >= tl.count - 1 && tl.composeOps.length ? tl.composeOps.length - 1 : -1;
  let decToDisp = IDENTITY;
  let displaySize = decodedSize;
  let decToFinal = IDENTITY;
  let finalSize = decodedSize;
  for (const t of list) {
    decToFinal = compose(t.m, decToFinal);
    finalSize = t.size;
    const opIndex = tl.composeOps.indexOf(t.op);
    if (opIndex >= 0 && opIndex <= composeIndex) {
      decToDisp = compose(t.m, decToDisp);
      displaySize = t.size;
    }
  }
  return { decodedSize, decToDisp, displaySize, decToFinal, finalSize };
}

export function decodedImageSize(res: TraceResult): [number, number] {
  const { avif } = res;
  if (avif.grid) return [avif.grid.outputWidth, avif.grid.outputHeight];
  const first = res.timeline.sections[0]?.frames.at(-1);
  if (first) return [first.width, first.height];
  return [avif.props.width, avif.props.height];
}

export interface FrameDraw {
  image: number;
  frame: number;
  ft: FrameTimeline;
  /** Stage snapshots for texture sets A and B. */
  a: number;
  b: number;
  mode: 0 | 1 | 2;
  /** Wipe position, in frame luma pixels (rows above use B). */
  wipeY: number;
  offset: [number, number];
  size: [number, number];
  isAlpha: boolean;
  /** For colour frames once alpha is applied: the alpha frame to use. */
  alpha?: { image: number; frame: number; stage: number };
}

/** The stages a frame went through, in order. */
const FILTER_ORDER = [STAGE.DEBLOCK_V, STAGE.DEBLOCK_H, STAGE.CDEF, STAGE.SUPERRES, STAGE.LR, STAGE.OUTPUT];

export function finalStage(res: TraceResult, image: number, frame: number): number {
  const stages = res.traces[image].frames[frame].stages;
  const ft = res.timeline.sections[image].frames[frame];
  let s: number = STAGE.RECON;
  for (const st of FILTER_ORDER) if (stages[st] && (st !== STAGE.OUTPUT || ft.filterSteps[st])) s = st;
  return s;
}

function frameState(res: TraceResult, ft: FrameTimeline, step: number, view: string): Omit<FrameDraw, 'offset' | 'size' | 'isAlpha'> {
  const base = { image: ft.image, frame: ft.frame, ft, wipeY: 0 };
  // The prediction and residual views always compare prediction with reconstruction.
  if (view === 'pred' || view === 'palette' || view === 'pred-palette' || view === 'residual') return { ...base, a: STAGE.PRED, b: STAGE.RECON, mode: 0 };
  if (step < ft.tileStepEnd) return { ...base, a: STAGE.PRED, b: STAGE.RECON, mode: 0 };
  let before: number = STAGE.RECON;
  const stages = res.traces[ft.image].frames[ft.frame].stages;
  for (const st of FILTER_ORDER) {
    const range = ft.filterSteps[st];
    if (!range || !stages[st]) continue;
    if (step < range[0]) return { ...base, a: before, b: before, mode: 2 };
    if (step < range[1]) {
      const rows = range[1] - range[0];
      const row = step - range[0] + 1;
      const h = ft.height;
      return { ...base, a: before, b: st, mode: rows > 1 ? 1 : 2, wipeY: (row / rows) * h };
    }
    before = st;
  }
  return { ...base, a: before, b: before, mode: 2 };
}

/** The frames to draw at `step`. */
export function framesAt(res: TraceResult, step: number, view: string): FrameDraw[] {
  const { timeline: tl, avif } = res;
  const sections = tl.sections;
  const stepImage = tl.image[step];
  const role = stepImage !== 255 ? sections[stepImage].coded.role : 'colour';
  const inCompose = tl.kind[step] === StepKind.Compose;
  const alphaApplied =
    inCompose && tl.composeOps.indexOf('alpha') >= 0 && tl.ref[step] >= tl.composeOps.indexOf('alpha');
  const draws: FrameDraw[] = [];
  const cellSize = avif.grid ? gridCellSize(res, role) : undefined;
  sections.forEach((section, image) => {
    if (section.coded.role !== role) return;
    // Layered images: show the latest layer that has started.
    const frames = section.frames.filter(Boolean);
    if (!frames.length) return;
    let ft = frames[0];
    for (const f of frames) if (f.tileStepStart <= step) ft = f;
    const cell = section.coded.cell;
    const offset: [number, number] = cell && cellSize ? [cell.column * cellSize[0], cell.row * cellSize[1]] : [0, 0];
    const size: [number, number] = cellSize ?? decodedImageSize(res);
    const draw: FrameDraw = { ...frameState(res, ft, step, view), offset, size, isAlpha: role === 'alpha' };
    // Layers can be smaller than the image; the wipe is in display units.
    draw.wipeY = (draw.wipeY / ft.height) * size[1];
    if (alphaApplied) {
      const ai = sections.findIndex(
        (s) => s.coded.role === 'alpha' && (!cell || (s.coded.cell?.row === cell.row && s.coded.cell?.column === cell.column)),
      );
      if (ai >= 0) {
        const af = sections[ai].frames.filter(Boolean).at(-1)!;
        draw.alpha = { image: ai, frame: af.frame, stage: finalStage(res, ai, af.frame) };
      }
    }
    draws.push(draw);
  });
  return draws;
}

function gridCellSize(res: TraceResult, role: string): [number, number] {
  const s = res.timeline.sections.find((x) => x.coded.role === role);
  const f = s?.frames.find(Boolean);
  return f ? [f.width, f.height] : [0, 0];
}

type Rect = [number, number, number, number];

/** Where the current step is, as rects in decoded coordinates. */
export function highlightAt(res: TraceResult, step: number, draws: FrameDraw[]): Rect[] {
  const tl = res.timeline;
  const image = tl.image[step];
  if (image === 255) return [];
  const draw = draws.find((d) => d.image === image && d.frame === tl.frame[step]);
  if (!draw) return [];
  const ft = draw.ft;
  const sx = draw.size[0] / ft.width;
  const sy = draw.size[1] / ft.height;
  const place = (x0: number, y0: number, x1: number, y1: number): Rect => [
    draw.offset[0] + x0 * sx,
    draw.offset[1] + y0 * sy,
    draw.offset[0] + x1 * sx,
    draw.offset[1] + y1 * sy,
  ];
  const trace = res.traces[image];
  const ref = tl.ref[step];
  switch (tl.kind[step]) {
    case StepKind.Block: {
      const b = trace.arrays[V.BLOCK];
      const o = ref * W.BLOCK;
      const x = b[o + B.MI_COL] * 4;
      const y = b[o + B.MI_ROW] * 4;
      return [place(x, y, x + BLOCK_W[b[o + B.BSIZE]], y + BLOCK_H[b[o + B.BSIZE]])];
    }
    case StepKind.PredIntra:
    case StepKind.Residual: {
      const t = trace.arrays[V.TXB];
      const o = ref * W.TXB;
      const plane = t[o + T.PLANE];
      const px = plane ? 1 << ft.ssX : 1;
      const py = plane ? 1 << ft.ssY : 1;
      const x = t[o + T.X] * px;
      const y = t[o + T.Y] * py;
      return [place(x, y, x + t[o + T.W] * px, y + t[o + T.H] * py)];
    }
    case StepKind.PredInter: {
      const b = trace.arrays[V.BLOCK];
      const o = ref * W.BLOCK;
      const x = b[o + B.MI_COL] * 4;
      const y = b[o + B.MI_ROW] * 4;
      return [place(x, y, x + BLOCK_W[b[o + B.BSIZE]], y + BLOCK_H[b[o + B.BSIZE]])];
    }
    case StepKind.FilterRow: {
      const y = ref * ft.filterRowHeight;
      return [place(0, y, ft.width, Math.min(ft.height, y + ft.filterRowHeight))];
    }
    default:
      return [];
  }
}
