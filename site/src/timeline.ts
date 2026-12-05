/**
 * The timeline: every step of decoding the file, in order, with the bits each
 * step consumed. It's built once per file (in the worker), from the parsed
 * container and the decoder traces.
 *
 * Steps are stored as parallel typed arrays, since there can be hundreds of
 * thousands of them.
 */
import type { AvifImage, CodedImage, Item } from './container/avif.ts';
import type { Box } from './container/boxes.ts';
import { type Category, CATEGORY_ORDER, siteInfo } from './decode/names.ts';
import type { RawTrace } from './decode/trace.ts';
import { B, F, PART, RB, STAGE, SYM, T, TILE, V, W } from './decode/trace-layout.ts';
import { type Obu, parseObus } from './obu/obu.ts';

export const StepKind = {
  Box: 0,
  ItemData: 1,
  Obu: 2,
  Block: 3,
  PredIntra: 4,
  PredInter: 5,
  Residual: 6,
  FilterRow: 7,
  Superres: 8,
  Grain: 9,
  Compose: 10,
} as const;
export type StepKind = (typeof StepKind)[keyof typeof StepKind];

export type StageKind =
  | 'container'
  | 'headers'
  | 'tiles'
  | 'deblock-v'
  | 'deblock-h'
  | 'cdef'
  | 'superres'
  | 'lr'
  | 'grain'
  | 'compose';

export type ComposeOp = 'upsample' | 'yuv-rgb' | 'alpha' | 'clap' | 'irot' | 'imir';

export interface Stage {
  kind: StageKind;
  label: string;
  /** Coded image index, or -1. */
  image: number;
  frame: number;
  stepStart: number;
  stepEnd: number;
}

/** Per-frame data the renderer and UI need. */
export interface FrameTimeline {
  image: number;
  frame: number;
  width: number;
  height: number;
  codedWidth: number;
  ssX: number;
  ssY: number;
  planes: number;
  /** Per plane: plane size in 4×4 cells, and the step at which each cell is predicted / reconstructed. */
  cells: { cols: number; rows: number; pred: Uint32Array; recon: Uint32Array }[];
  /** First step of the frame's tile decode, and of each superblock. */
  tileStepStart: number;
  tileStepEnd: number;
  sbSteps: Uint32Array;
  /** First and last step of each filter stage, by stage index (STAGE.*). -1 if not run. */
  filterSteps: Record<number, [number, number]>;
  /** Stage snapshot used as the "after" image of each filter step. */
  filterRowHeight: number;
}

export interface ImageSection {
  coded: CodedImage;
  /** Absolute file offset for each byte of the item's data (via its extents). */
  obus: Obu[];
  frames: FrameTimeline[];
}

export interface Timeline {
  count: number;
  kind: Uint8Array;
  /** Coded image index, or 255 for steps that aren't about one. */
  image: Uint8Array;
  frame: Uint16Array;
  ref: Int32Array;
  symStart: Int32Array;
  symEnd: Int32Array;
  stage: Uint16Array;
  /** Bits consumed before each step (count + 1 entries). */
  bitsBefore: Float64Array;
  /** Per category, cumulative bits before each step: [category * (count + 1) + step]. */
  categoryBefore: Float64Array;
  /** Category of each step's bits, if it's a single one (else 255). */
  stepCategory: Uint8Array;
  stages: Stage[];
  sections: ImageSection[];
  composeOps: ComposeOp[];
  containerBoxes: Box[];
  totalBits: number;
}

interface Builder {
  kind: number[];
  image: number[];
  frame: number[];
  ref: number[];
  symStart: number[];
  symEnd: number[];
  stage: number[];
  /** Per step: list of [category, bits]. */
  bits: [Category, number][][];
  stages: Stage[];
}

function addStep(
  b: Builder,
  stage: Omit<Stage, 'stepStart' | 'stepEnd'>,
  kind: StepKind,
  ref: number,
  bits: [Category, number][],
  symStart = -1,
  symEnd = -1,
): number {
  let s = b.stages[b.stages.length - 1];
  if (!s || s.kind !== stage.kind || s.image !== stage.image || s.frame !== stage.frame) {
    s = { ...stage, stepStart: b.kind.length, stepEnd: b.kind.length };
    b.stages.push(s);
  }
  const i = b.kind.length;
  b.kind.push(kind);
  b.image.push(stage.image < 0 ? 255 : stage.image);
  b.frame.push(stage.frame);
  b.ref.push(ref);
  b.symStart.push(symStart);
  b.symEnd.push(symEnd);
  b.stage.push(b.stages.length - 1);
  b.bits.push(bits);
  s.stepEnd = i + 1;
  return i;
}

/** Symbol bits, in bits (fractional). */
export function symbolBits(trace: RawTrace, i: number): number {
  const s = trace.arrays[V.SYM];
  const tiles = trace.arrays[V.TILE];
  const tile = s[i * W.SYM + SYM.TILE];
  const prev =
    i > 0 && s[(i - 1) * W.SYM + SYM.TILE] === tile
      ? s[(i - 1) * W.SYM + SYM.TELL_END]
      : tiles[tile * W.TILE + TILE.INIT_TELL];
  return (s[i * W.SYM + SYM.TELL_END] - prev) / 8;
}

function addSymbolBits(trace: RawTrace, from: number, to: number, out: Map<Category, number>) {
  const s = trace.arrays[V.SYM];
  for (let i = from; i < to; i++) {
    const cat = siteInfo(trace.sites[s[i * W.SYM + SYM.SITE]]).category;
    out.set(cat, (out.get(cat) ?? 0) + symbolBits(trace, i));
  }
}

function bitsList(m: Map<Category, number>): [Category, number][] {
  return [...m.entries()].filter(([, v]) => v > 0);
}

/** Bytes of the file that belong to items' data, per box, so container steps don't count them twice. */
function itemBytesIn(box: Box, items: Iterable<Item>): number {
  let n = 0;
  for (const item of items) {
    for (const e of item.extents) {
      const s = Math.max(e.offset, box.start + box.headerSize);
      const end = Math.min(e.offset + e.length, box.end);
      if (end > s) n += end - s;
    }
  }
  return n;
}

export function buildTimeline(avif: AvifImage, coded: CodedImage[], traces: RawTrace[]): Timeline {
  const b: Builder = {
    kind: [],
    image: [],
    frame: [],
    ref: [],
    symStart: [],
    symEnd: [],
    stage: [],
    bits: [],
    stages: [],
  };

  // --- Container.
  const containerStage = { kind: 'container' as const, label: 'Container', image: -1, frame: 0 };
  const containerBoxes: Box[] = [];
  const items = [...avif.items.values()];
  const tracedItems = new Set(coded.map((c) => c.item));
  const pushBox = (box: Box) => {
    const i = containerBoxes.length;
    containerBoxes.push(box);
    const bits = ((box.end - box.start) - itemBytesIn(box, items)) * 8;
    addStep(b, containerStage, StepKind.Box, i, [['container', bits]]);
  };
  for (const box of avif.boxes) {
    if (box.type === 'meta') {
      // The meta header, then each child.
      pushBox({ ...box, end: box.start + box.headerSize + 4, children: [] });
      for (const child of box.children) pushBox(child);
    } else {
      pushBox(box);
    }
  }
  // Data of items that aren't decoded (Exif, XMP, thumbnails…).
  for (const item of items) {
    if (tracedItems.has(item) || !item.data.length || item.type === 'grid' || item.type === 'tmap') continue;
    addStep(b, { ...containerStage, label: 'Other items' }, StepKind.ItemData, item.id, [
      ['metadata', item.data.length * 8],
    ]);
  }
  // Grid and tmap item data is small, structural, and counted as container.
  for (const item of items) {
    if (item.type !== 'grid' && item.type !== 'tmap') continue;
    addStep(b, containerStage, StepKind.ItemData, item.id, [['container', item.data.length * 8]]);
  }

  // --- Each coded image.
  const sections: ImageSection[] = [];
  coded.forEach((img, imageIndex) => {
    const trace = traces[imageIndex];
    const obus = parseObus(img.item.data, 0);
    const section: ImageSection = { coded: img, obus, frames: [] };
    sections.push(section);
    const roleLabel = img.role === 'colour' ? '' : img.role === 'alpha' ? 'Alpha: ' : 'Gain map: ';
    const cellLabel = img.cell ? `Cell ${img.cell.row + 1},${img.cell.column + 1}: ` : '';
    const prefix = roleLabel + cellLabel;

    const rbs = trace.arrays[V.RB];
    const tiles = trace.arrays[V.TILE];
    const numTiles = tiles.length / W.TILE;
    const framesRec = trace.arrays[V.FRAME];
    const numFrames = framesRec.length / W.FRAME;

    // Header bits by OBU.
    const rbByObu = obus.map(() => new Map<Category, number>());
    for (let i = 0; i < rbs.length; i += W.RB) {
      const byte = rbs[i + RB.BIT_POS] >> 3;
      const o = obus.findIndex((ob) => byte >= ob.payloadStart && byte < ob.end);
      if (o < 0) continue;
      const cat = siteInfo(trace.sites[rbs[i + RB.SITE]]).category;
      const m = rbByObu[o];
      m.set(cat, (m.get(cat) ?? 0) + rbs[i + RB.NBITS]);
    }

    let tileIndex = 0;
    obus.forEach((obu, o) => {
      // Tiles in this OBU.
      const obuTiles: number[] = [];
      while (tileIndex < numTiles && tiles[tileIndex * W.TILE + TILE.BYTE_OFFSET] < obu.end) {
        obuTiles.push(tileIndex++);
      }
      const frameOfTiles = obuTiles.length ? tiles[obuTiles[0] * W.TILE + TILE.FRAME] : -1;
      const headerFrame = frameOfTiles >= 0 ? frameOfTiles : section.frames.length;
      const m = rbByObu[o];
      const obuHeaderBits = obu.fields.reduce((n, f) => n + f.bitLength, 0);
      let accounted = obuHeaderBits;
      for (const v of m.values()) accounted += v;
      let tileBytes = 0;
      for (const t of obuTiles) tileBytes += tiles[t * W.TILE + TILE.BYTE_SIZE];
      const rest = (obu.end - obu.start) * 8 - accounted - tileBytes * 8;
      const headerBits: [Category, number][] = [['obu', obuHeaderBits], ...bitsList(m)];
      if (rest > 0) headerBits.push([obuTiles.length ? 'tile-info' : 'padding', rest]);
      addStep(
        b,
        { kind: 'headers', label: `${prefix}Headers`, image: imageIndex, frame: Math.min(headerFrame, numFrames - 1) },
        StepKind.Obu,
        o,
        headerBits,
      );

      for (const t of obuTiles) {
        const frame = tiles[t * W.TILE + TILE.FRAME];
        let ft = section.frames[frame];
        if (!ft) {
          ft = makeFrameTimeline(trace, imageIndex, frame, b.kind.length);
          section.frames[frame] = ft;
        }
        addTileSteps(b, trace, t, ft, prefix, numFrames);
        const lastTileOfFrame = t + 1 >= numTiles || tiles[(t + 1) * W.TILE + TILE.FRAME] !== frame;
        if (lastTileOfFrame) {
          ft.tileStepEnd = b.kind.length;
          addFilterSteps(b, trace, ft, prefix, numFrames);
        }
      }
    });
  });

  // --- Composition, once all coded images are decoded.
  const composeOps: ComposeOp[] = [];
  const first = coded.find((c) => c.role === 'colour');
  const av1C = first?.av1C;
  if (av1C && !av1C.monochrome && (av1C.chromaSubsamplingX || av1C.chromaSubsamplingY)) composeOps.push('upsample');
  composeOps.push('yuv-rgb');
  if (avif.alpha.length) composeOps.push('alpha');
  if (avif.props.clap) composeOps.push('clap');
  if (avif.props.irot) composeOps.push('irot');
  if (avif.props.imir !== undefined) composeOps.push('imir');
  composeOps.forEach((_, i) => {
    addStep(b, { kind: 'compose', label: 'Final image', image: -1, frame: 0 }, StepKind.Compose, i, []);
  });

  return finish(b, sections, composeOps, containerBoxes);
}

function makeFrameTimeline(trace: RawTrace, image: number, frame: number, firstStep: number): FrameTimeline {
  const f = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const planes = f[F.MONO] ? 1 : 3;
  const recon = trace.frames[frame].stages[STAGE.RECON];
  const cells = [];
  for (let p = 0; p < planes; p++) {
    const pw = recon?.[p]?.width ?? 0;
    const ph = recon?.[p]?.height ?? 0;
    const cols = Math.ceil(pw / 4);
    const rows = Math.ceil(ph / 4);
    cells.push({
      cols,
      rows,
      pred: new Uint32Array(cols * rows).fill(0xffffffff),
      recon: new Uint32Array(cols * rows).fill(0xffffffff),
    });
  }
  return {
    image,
    frame,
    width: f[F.WIDTH],
    height: f[F.HEIGHT],
    codedWidth: f[F.CODED_WIDTH],
    ssX: f[F.SS_X],
    ssY: f[F.SS_Y],
    planes,
    cells,
    tileStepStart: firstStep,
    tileStepEnd: firstStep,
    sbSteps: new Uint32Array(),
    filterSteps: {},
    filterRowHeight: 64,
  };
}

function fillCells(
  ft: FrameTimeline,
  plane: number,
  x: number,
  y: number,
  w: number,
  h: number,
  pred: number,
  recon: number,
) {
  const c = ft.cells[plane];
  if (!c) return;
  const x0 = x >> 2;
  const y0 = y >> 2;
  const x1 = Math.min(c.cols, (x + w + 3) >> 2);
  const y1 = Math.min(c.rows, (y + h + 3) >> 2);
  for (let cy = y0; cy < y1; cy++) {
    for (let cx = x0; cx < x1; cx++) {
      const i = cy * c.cols + cx;
      c.pred[i] = pred;
      c.recon[i] = recon;
    }
  }
}

const BLOCK_W = [4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64, 128, 128, 4, 16, 8, 32, 16, 64];
const BLOCK_H = [4, 8, 4, 8, 16, 8, 16, 32, 16, 32, 64, 32, 64, 128, 64, 128, 16, 4, 32, 8, 64, 16];

function addTileSteps(b: Builder, trace: RawTrace, t: number, ft: FrameTimeline, prefix: string, numFrames: number) {
  const tiles = trace.arrays[V.TILE];
  const blocks = trace.arrays[V.BLOCK];
  const txbs = trace.arrays[V.TXB];
  const parts = trace.arrays[V.PART];
  const fr = trace.arrays[V.FRAME];
  const numBlocks = blocks.length / W.BLOCK;
  const symCount = trace.arrays[V.SYM].length / W.SYM;
  const tileSymStart = tiles[t * W.TILE + TILE.SYM_START];
  const nextTileSym = t + 1 < tiles.length / W.TILE ? tiles[(t + 1) * W.TILE + TILE.SYM_START] : symCount;
  const frame = ft.frame;
  const sbPx = fr[frame * W.FRAME + F.SB_SIZE];
  const stage = {
    kind: 'tiles' as const,
    label: `${prefix}Tiles${numFrames > 1 ? ` (layer ${frame + 1})` : ''}`,
    image: ft.image,
    frame,
  };

  const sbSteps = Array.from(ft.sbSteps);
  // The first block whose symbols start in this tile.
  let bi = lowerBound(blocks, W.BLOCK, B.SYM_START, tileSymStart);
  let pi = lowerBound(parts, W.PART, PART.SYM_START, tileSymStart);
  let cursor = tileSymStart;
  let first = true;
  const tileBytes = tiles[t * W.TILE + TILE.BYTE_SIZE];
  const initTell = tiles[t * W.TILE + TILE.INIT_TELL];

  while (bi < numBlocks && blocks[bi * W.BLOCK + B.SYM_START] < nextTileSym) {
    const o = bi * W.BLOCK;
    // A partition at superblock size before this block starts a superblock.
    while (pi < parts.length / W.PART && parts[pi * W.PART + PART.SYM_START] <= blocks[o + B.SYM_START]) {
      const bs = parts[pi * W.PART + PART.BSIZE];
      if (BLOCK_W[bs] === sbPx && BLOCK_H[bs] === sbPx) sbSteps.push(b.kind.length);
      pi++;
    }
    const txStart = blocks[o + B.TXB_START];
    const txEnd = blocks[o + B.TXB_END];
    const blockSymEnd = blocks[o + B.SYM_END];
    const modeEnd = txEnd > txStart ? txbs[txStart * W.TXB + T.SYM_START] : blockSymEnd;
    const bits = new Map<Category, number>();
    if (first) {
      bits.set('entropy', initTell / 8);
      first = false;
    }
    addSymbolBits(trace, cursor, modeEnd, bits);
    addStep(b, stage, StepKind.Block, bi, bitsList(bits), cursor, modeEnd);
    cursor = modeEnd;

    const isInter = blocks[o + B.IS_INTER] || blocks[o + B.INTRABC];
    const miRow = blocks[o + B.MI_ROW];
    const miCol = blocks[o + B.MI_COL];
    const bs = blocks[o + B.BSIZE];
    if (isInter) {
      const predStep = addStep(b, stage, StepKind.PredInter, bi, []);
      for (let p = 0; p < ft.planes; p++) {
        if (p && !blocks[o + B.CHROMA_REF]) break;
        const ssx = p ? ft.ssX : 0;
        const ssy = p ? ft.ssY : 0;
        // Sub-8×8 chroma covers the 8×8 luma area ending at this block.
        const x = ((miCol * 4) >> ssx) - (p && ssx && BLOCK_W[bs] === 4 ? 2 : 0);
        const y = ((miRow * 4) >> ssy) - (p && ssy && BLOCK_H[bs] === 4 ? 2 : 0);
        const w = Math.max(4, BLOCK_W[bs] >> ssx);
        const h = Math.max(4, BLOCK_H[bs] >> ssy);
        fillCells(ft, p, Math.max(0, x), Math.max(0, y), w, h, predStep, predStep);
      }
    }
    for (let ti = txStart; ti < txEnd; ti++) {
      const to = ti * W.TXB;
      const symS = txbs[to + T.SYM_START];
      const symE = ti + 1 < txEnd ? txbs[(ti + 1) * W.TXB + T.SYM_START] : blockSymEnd;
      const tb = new Map<Category, number>();
      addSymbolBits(trace, symS, symE, tb);
      const plane = txbs[to + T.PLANE];
      const x = txbs[to + T.X];
      const y = txbs[to + T.Y];
      const w = txbs[to + T.W];
      const h = txbs[to + T.H];
      if (txbs[to + T.IS_INTER]) {
        const rs = addStep(b, stage, StepKind.Residual, ti, bitsList(tb), symS, symE);
        // Keep the prediction step for these cells, and reconstruct now.
        const c = ft.cells[plane];
        if (c) {
          const x1 = Math.min(c.cols, (x + w + 3) >> 2);
          const y1 = Math.min(c.rows, (y + h + 3) >> 2);
          for (let cy = y >> 2; cy < y1; cy++) for (let cx = x >> 2; cx < x1; cx++) c.recon[cy * c.cols + cx] = rs;
        }
      } else if (txbs[to + T.EOB] > 0) {
        const ps = addStep(b, stage, StepKind.PredIntra, ti, []);
        const rs = addStep(b, stage, StepKind.Residual, ti, bitsList(tb), symS, symE);
        fillCells(ft, plane, x, y, w, h, ps, rs);
      } else {
        const ps = addStep(b, stage, StepKind.PredIntra, ti, bitsList(tb), symS, symE);
        fillCells(ft, plane, x, y, w, h, ps, ps);
      }
      cursor = symE;
    }
    cursor = Math.max(cursor, blockSymEnd);
    bi++;
  }
  // Leftover symbols (shouldn't happen) and the bits after the last symbol.
  const tail = new Map<Category, number>();
  addSymbolBits(trace, cursor, nextTileSym, tail);
  const lastTell = nextTileSym > tileSymStart ? trace.arrays[V.SYM][(nextTileSym - 1) * W.SYM + SYM.TELL_END] : initTell;
  const padding = tileBytes * 8 - lastTell / 8;
  if (padding > 0) tail.set('padding', (tail.get('padding') ?? 0) + padding);
  const last = b.bits.length - 1;
  if (last >= 0 && b.kind[last] !== StepKind.Obu) {
    const merged = new Map(b.bits[last]);
    for (const [k, v] of tail) merged.set(k, (merged.get(k) ?? 0) + v);
    b.bits[last] = bitsList(merged);
  }
  ft.sbSteps = Uint32Array.from(sbSteps);
}

function addFilterSteps(b: Builder, trace: RawTrace, ft: FrameTimeline, prefix: string, numFrames: number) {
  const stages = trace.frames[ft.frame].stages;
  const layer = numFrames > 1 ? ` (layer ${ft.frame + 1})` : '';
  const rows = Math.ceil((stages[STAGE.RECON]?.[0]?.height ?? 0) / ft.filterRowHeight);
  const add = (st: number, kind: StageKind, label: string) => {
    if (!stages[st]) return;
    const start = b.kind.length;
    for (let r = 0; r < rows; r++) {
      addStep(b, { kind, label: prefix + label + layer, image: ft.image, frame: ft.frame }, StepKind.FilterRow, r, []);
    }
    ft.filterSteps[st] = [start, b.kind.length];
  };
  add(STAGE.DEBLOCK_V, 'deblock-v', 'Deblock: vertical edges');
  add(STAGE.DEBLOCK_H, 'deblock-h', 'Deblock: horizontal edges');
  add(STAGE.CDEF, 'cdef', 'CDEF');
  if (stages[STAGE.SUPERRES]) {
    const s = addStep(
      b,
      { kind: 'superres', label: `${prefix}Super-resolution${layer}`, image: ft.image, frame: ft.frame },
      StepKind.Superres,
      0,
      [],
    );
    ft.filterSteps[STAGE.SUPERRES] = [s, s + 1];
  }
  add(STAGE.LR, 'lr', 'Loop restoration');
  const f = trace.arrays[V.FRAME];
  if (f[ft.frame * W.FRAME + F.GRAIN] >= 0 && stages[STAGE.OUTPUT]) {
    const s = addStep(
      b,
      { kind: 'grain', label: `${prefix}Film grain${layer}`, image: ft.image, frame: ft.frame },
      StepKind.Grain,
      0,
      [],
    );
    ft.filterSteps[STAGE.OUTPUT] = [s, s + 1];
  }
}

function lowerBound(arr: Int32Array, stride: number, field: number, value: number): number {
  let lo = 0;
  let hi = arr.length / stride;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid * stride + field] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function finish(b: Builder, sections: ImageSection[], composeOps: ComposeOp[], containerBoxes: Box[]): Timeline {
  const count = b.kind.length;
  const C = CATEGORY_ORDER.length;
  const catIndex = new Map(CATEGORY_ORDER.map((c, i) => [c, i]));
  const bitsBefore = new Float64Array(count + 1);
  const categoryBefore = new Float64Array(C * (count + 1));
  const stepCategory = new Uint8Array(count).fill(255);
  const running = new Float64Array(C);
  let total = 0;
  for (let i = 0; i < count; i++) {
    bitsBefore[i] = total;
    for (let c = 0; c < C; c++) categoryBefore[c * (count + 1) + i] = running[c];
    const list = b.bits[i];
    if (list.length === 1) stepCategory[i] = catIndex.get(list[0][0])!;
    for (const [cat, v] of list) {
      running[catIndex.get(cat)!] += v;
      total += v;
    }
  }
  bitsBefore[count] = total;
  for (let c = 0; c < C; c++) categoryBefore[c * (count + 1) + count] = running[c];
  return {
    count,
    kind: Uint8Array.from(b.kind),
    image: Uint8Array.from(b.image),
    frame: Uint16Array.from(b.frame),
    ref: Int32Array.from(b.ref),
    symStart: Int32Array.from(b.symStart),
    symEnd: Int32Array.from(b.symEnd),
    stage: Uint16Array.from(b.stage),
    bitsBefore,
    categoryBefore,
    stepCategory,
    stages: b.stages,
    sections,
    composeOps,
    containerBoxes,
    totalBits: total,
  };
}

/** Bits consumed by a step, per category. */
export function stepBits(tl: Timeline, step: number): Map<Category, number> {
  const m = new Map<Category, number>();
  const n = tl.count + 1;
  CATEGORY_ORDER.forEach((c, i) => {
    const v = tl.categoryBefore[i * n + step + 1] - tl.categoryBefore[i * n + step];
    if (v > 1e-9) m.set(c, v);
  });
  return m;
}

/** Bits consumed up to (and including) a step, per category. */
export function bitsUpTo(tl: Timeline, step: number): number[] {
  const n = tl.count + 1;
  const s = Math.min(step + 1, tl.count);
  return CATEGORY_ORDER.map((_, i) => tl.categoryBefore[i * n + s]);
}
