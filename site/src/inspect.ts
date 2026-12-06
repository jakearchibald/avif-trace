/** Lookups the UI uses to describe steps, blocks and bytes. */
import type { Item } from './container/avif.ts';
import { BLOCK_H, BLOCK_W } from './decode/av1.ts';
import { siteInfo } from './decode/names.ts';
import { B, F, RB, SYM, T, TILE, V, W } from './decode/trace-layout.ts';
import type { TraceResult } from './decode/trace-protocol.ts';
import { symbolBits, type FrameTimeline } from './timeline.ts';

/** Maps an offset in an item's (concatenated) data to a file offset. */
export function itemToFile(item: Item, offset: number): number {
  let at = 0;
  for (const e of item.extents) {
    if (offset < at + e.length) return e.offset + offset - at;
    at += e.length;
  }
  const last = item.extents.at(-1);
  return last ? last.offset + last.length : offset;
}

export interface SymbolRow {
  name: string;
  value: number;
  bits: number;
  category: string;
  source?: string;
  /** The probability of each possible value, as the decoder modelled it when reading this symbol. */
  probs?: number[];
  /** For literals (plain bits): how many, each equally likely. */
  literalBits?: number;
}

/**
 * The distribution a symbol was read with. AV1 stores these as inverse CDFs
 * in 15 bits, and the decoder also reserves a minimum range for every value
 * (EC_MIN_PROB, 4, out of a range of 2¹⁵–2¹⁶), so even a value the CDF gives
 * no chance can be coded, at about 13 bits. That minimum is modelled here at
 * the range's geometric mean, so the probabilities are close, not exact.
 */
export function symbolDistribution(res: TraceResult, image: number, i: number): Pick<SymbolRow, 'probs' | 'literalBits'> {
  const trace = res.traces[image];
  const d = trace.arrays[V.DIST];
  const at = trace.arrays[V.SYM][i * W.SYM + SYM.DIST];
  const n = d[at];
  // Literals (including zero-bit ones, which read nothing).
  if (n <= 0) return { literalBits: -n };
  const probs: number[] = [];
  let prev = 0;
  for (let k = 0; k < n - 1; k++) {
    const word = d[at + 1 + (k >> 1)];
    const icdf = k & 1 ? word >>> 16 : word & 0xffff;
    const c = (32768 - icdf) / 32768;
    probs.push(c - prev);
    prev = c;
  }
  probs.push(1 - prev);
  const min = 4 / (32768 * Math.SQRT2);
  return { probs: probs.map((p) => p * (1 - n * min) + min) };
}

export function symbols(res: TraceResult, image: number, from: number, to: number): SymbolRow[] {
  const trace = res.traces[image];
  const s = trace.arrays[V.SYM];
  const rows: SymbolRow[] = [];
  for (let i = from; i < to && i * W.SYM < s.length; i++) {
    const info = siteInfo(trace.sites[s[i * W.SYM + SYM.SITE]]);
    rows.push({
      name: info.name,
      value: s[i * W.SYM + SYM.VALUE],
      bits: symbolBits(trace, i),
      category: info.category,
      source: info.source,
      ...symbolDistribution(res, image, i),
    });
  }
  return rows;
}

export interface HeaderRow {
  name: string;
  value: number;
  bitPos: number;
  bits: number;
  category: string;
  source?: string;
}

/** Header (plain-bit) reads within a byte range of an item's data. */
export function headerReads(res: TraceResult, image: number, start: number, end: number): HeaderRow[] {
  const trace = res.traces[image];
  const rb = trace.arrays[V.RB];
  const rows: HeaderRow[] = [];
  for (let i = 0; i < rb.length; i += W.RB) {
    const byte = rb[i + RB.BIT_POS] >> 3;
    if (byte < start || byte >= end) continue;
    const info = siteInfo(trace.sites[rb[i + RB.SITE]]);
    rows.push({
      name: info.name,
      value: rb[i + RB.VALUE],
      bitPos: rb[i + RB.BIT_POS],
      bits: rb[i + RB.NBITS],
      category: info.category,
      source: info.source,
      ...symbolDistribution(res, image, i),
    });
  }
  return rows;
}

/** Per frame, the block covering each 4×4 luma cell. */
const blockMaps = new WeakMap<FrameTimeline, Int32Array>();

export function blockMap(res: TraceResult, ft: FrameTimeline): { map: Int32Array; cols: number; rows: number } {
  const cols = Math.ceil(ft.codedWidth / 4);
  const rows = Math.ceil(ft.height / 4);
  let map = blockMaps.get(ft);
  if (!map) {
    map = new Int32Array(cols * rows).fill(-1);
    const trace = res.traces[ft.image];
    const blocks = trace.arrays[V.BLOCK];
    const fr = trace.arrays[V.FRAME].subarray(ft.frame * W.FRAME, (ft.frame + 1) * W.FRAME);
    const start = fr[V.BLOCK] / W.BLOCK;
    const end = fr[F.ENDS + V.BLOCK] / W.BLOCK;
    for (let i = start; i < end; i++) {
      const o = i * W.BLOCK;
      const c0 = blocks[o + B.MI_COL];
      const r0 = blocks[o + B.MI_ROW];
      const bs = blocks[o + B.BSIZE];
      const c1 = Math.min(cols, c0 + BLOCK_W[bs] / 4);
      const r1 = Math.min(rows, r0 + BLOCK_H[bs] / 4);
      for (let r = r0; r < r1; r++) map.fill(i, r * cols + c0, r * cols + c1);
    }
    blockMaps.set(ft, map);
  }
  return { map, cols, rows };
}

/** The block at a frame-local luma position, or -1. */
export function blockAt(res: TraceResult, ft: FrameTimeline, x: number, y: number): number {
  const { map, cols, rows } = blockMap(res, ft);
  const c = Math.floor(x / 4);
  const r = Math.floor(y / 4);
  if (c < 0 || r < 0 || c >= cols || r >= rows) return -1;
  return map[r * cols + c];
}

/** Approximate file byte the arithmetic decoder had reached after a symbol. */
export function symbolByte(res: TraceResult, image: number, sym: number): number | undefined {
  const trace = res.traces[image];
  const s = trace.arrays[V.SYM];
  if (sym < 0 || sym * W.SYM >= s.length) return undefined;
  const tile = s[sym * W.SYM + SYM.TILE];
  const offset = trace.arrays[V.TILE][tile * W.TILE + TILE.BYTE_OFFSET];
  const item = res.timeline.sections[image].coded.item;
  return itemToFile(item, offset + Math.floor(s[sym * W.SYM + SYM.TELL_END] / 64));
}

export function formatBits(bits: number): string {
  if (bits < 64) return `${Number.isInteger(bits) ? bits : bits.toFixed(2)} bit${bits === 1 ? '' : 's'}`;
  const bytes = bits / 8;
  if (bytes < 10_000) return `${bytes.toFixed(bytes < 100 ? 1 : 0)} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}
