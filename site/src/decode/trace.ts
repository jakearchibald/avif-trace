/**
 * Runs the tracing decoder (wasm) on one AV1 image item and copies everything
 * out of the wasm heap. Works in a worker and in Node (tests).
 */
import { F, NUM_STAGES, T, V, W } from './trace-layout.ts';

export interface TraceModule {
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  UTF8ToString(ptr: number): string;
  _malloc(n: number): number;
  _free(ptr: number): void;
  _trace_decode(data: number, size: number, allLayers: number, operatingPoint: number): number;
  _trace_free(): void;
  _trace_sites(): number;
  _trace_num_frames(): number;
  _trace_num_outputs(): number;
  _trace_output_frame(i: number): number;
  _trace_get(which: number): number;
  _trace_len(which: number): number;
  _trace_plane(frame: number, stage: number, plane: number): number;
  _trace_plane_width(frame: number, stage: number, plane: number): number;
  _trace_plane_height(frame: number, stage: number, plane: number): number;
  _trace_bytes_per_sample(frame: number): number;
  _trace_layout(i: number): number;
}

export interface Site {
  kind: 's' | 'h';
  func: string;
  file: string;
  line: number;
}

export interface Plane {
  width: number;
  height: number;
  data: Uint8Array | Uint16Array;
}

export interface FrameImages {
  bytesPerSample: 1 | 2;
  /** Indexed by STAGE; undefined when the stage didn't run. */
  stages: (Plane[] | undefined)[];
}

export interface RawTrace {
  sites: Site[];
  /** Indexed by V. */
  arrays: Int32Array[];
  frames: FrameImages[];
  /** Frame index of each output (shown) frame, in order. */
  outputs: number[];
}

export class DecodeError extends Error {}

export function traceDecode(
  mod: TraceModule,
  data: Uint8Array,
  { allLayers = true, operatingPoint = 0 } = {},
): RawTrace {
  const ptr = mod._malloc(data.length);
  mod.HEAPU8.set(data, ptr);
  try {
    const err = mod._trace_decode(ptr, data.length, allLayers ? 1 : 0, operatingPoint);
    if (err) throw new DecodeError(`The AV1 decoder failed (error ${err}).`);
    const sites = mod
      .UTF8ToString(mod._trace_sites())
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [kind, func, file, l] = line.split('\t');
        return { kind: kind as Site['kind'], func, file, line: Number(l) };
      });
    const arrays: Int32Array[] = [];
    for (let v = 0; v <= V.GRAIN; v++) {
      const len = mod._trace_len(v);
      const p = mod._trace_get(v);
      arrays.push(len ? mod.HEAP32.slice(p >> 2, (p >> 2) + len) : new Int32Array());
    }
    arrays[V.RB] = dedupeHeaderReads(arrays[V.RB]);
    const frames: FrameImages[] = [];
    const numFrames = mod._trace_num_frames();
    for (let f = 0; f < numFrames; f++) {
      const bps = (mod._trace_bytes_per_sample(f) || 1) as 1 | 2;
      const stages: (Plane[] | undefined)[] = [];
      for (let s = 0; s < NUM_STAGES; s++) {
        const planes: Plane[] = [];
        for (let p = 0; p < 3; p++) {
          const dp = mod._trace_plane(f, s, p);
          if (!dp) break;
          const width = mod._trace_plane_width(f, s, p);
          const height = mod._trace_plane_height(f, s, p);
          const n = width * height;
          const data =
            bps === 2
              ? new Uint16Array(mod.HEAPU8.buffer.slice(dp, dp + n * 2))
              : mod.HEAPU8.slice(dp, dp + n);
          planes.push({ width, height, data });
        }
        stages.push(planes.length ? planes : undefined);
      }
      frames.push({ bytesPerSample: bps, stages });
    }
    const outputs = Array.from({ length: mod._trace_num_outputs() }, (_, i) => mod._trace_output_frame(i));
    return { sites, arrays, frames, outputs };
  } finally {
    mod._trace_free();
    mod._free(ptr);
  }
}

/**
 * libaom peeks at the sequence header (re-reading the first fields) before
 * decoding it, so keep only the last read at each bit position, in order.
 */
function dedupeHeaderReads(rb: Int32Array): Int32Array {
  const byPos = new Map<number, number>();
  for (let i = 0; i < rb.length; i += W.RB) byPos.set(rb[i + 1], i);
  const order = [...byPos.keys()].sort((a, b) => a - b);
  const out = new Int32Array(order.length * W.RB);
  order.forEach((pos, k) => out.set(rb.subarray(byPos.get(pos)!, byPos.get(pos)! + W.RB), k * W.RB));
  return out;
}

/** Checks trace-layout.ts against the C side's constants. */
export function checkLayout(mod: TraceModule): string[] {
  const expected = [
    W.SYM,
    W.RB,
    W.TILE,
    W.PART,
    W.LRU,
    W.BLOCK,
    W.TXB,
    W.EDGE,
    W.CDEF_FB,
    W.CDEF_BLK,
    W.FRAME,
    F.GRAIN,
    F.REFS,
    F.DEQUANT,
    F.SEG_QINDEX,
    F.ENDS,
    39, // B.LOSSLESS
    14, // T.HAS_PRED
    F.TILE_ROW_START,
    W.GRAIN,
    T.EDGE_OFFSET,
    V.GRAIN, // V_COUNT
    W.COEF,
    T.TX_SHIFT,
  ];
  const problems: string[] = [];
  expected.forEach((v, i) => {
    const actual = mod._trace_layout(i);
    if (actual !== v) problems.push(`layout[${i}]: C has ${actual}, TS has ${v}`);
  });
  return problems;
}
