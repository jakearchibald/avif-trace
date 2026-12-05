/// <reference lib="webworker" />
import createTraceModule from '../../../codecs/aom/trace.js';
import wasmUrl from '../../../codecs/aom/trace.wasm?url';
import { parseAvif } from '../container/avif.ts';
import { buildTimeline } from '../timeline.ts';
import { type TraceModule, traceDecode } from './trace.ts';
import type { TraceRequest, TraceResponse, TraceResult } from './trace-protocol.ts';

let mod: Promise<TraceModule> | undefined;

function post(message: TraceResponse, transfer: Transferable[] = []) {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(message, transfer);
}

self.onmessage = async ({ data }: MessageEvent<TraceRequest>) => {
  try {
    const start = performance.now();
    post({ type: 'progress', message: 'Reading the container…' });
    const avif = parseAvif(data.bytes);
    mod ??= createTraceModule({ locateFile: () => wasmUrl }) as Promise<TraceModule>;
    const m = await mod;
    const coded = [...avif.colour, ...avif.alpha, ...(avif.gainMap?.images ?? [])];
    const traces = coded.map((c, i) => {
      post({ type: 'progress', message: `Decoding ${c.role} image ${i + 1} of ${coded.length}…` });
      // All layers of a layered image, from the selected operating point.
      return traceDecode(m, c.item.data, { allLayers: true, operatingPoint: avif.props.a1op ?? 0 });
    });
    post({ type: 'progress', message: 'Building the timeline…' });
    const timeline = buildTimeline(avif, coded, traces);
    const result: TraceResult = { avif, coded, traces, timeline };
    post({ type: 'done', result, ms: performance.now() - start }, transferables(traces, timeline));
  } catch (e) {
    post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};

function transferables(traces: TraceResult['traces'], timeline: TraceResult['timeline']): Transferable[] {
  const set = new Set<ArrayBuffer>();
  const add = (a: ArrayBufferView) => set.add(a.buffer as ArrayBuffer);
  for (const t of traces) {
    t.arrays.forEach(add);
    for (const f of t.frames) for (const s of f.stages) s?.forEach((p) => add(p.data));
  }
  for (const v of [timeline.kind, timeline.image, timeline.frame, timeline.ref, timeline.symStart, timeline.symEnd,
    timeline.stage, timeline.bitsBefore, timeline.categoryBefore, timeline.stepCategory]) add(v);
  for (const s of timeline.sections) for (const f of s.frames) {
    add(f.sbSteps);
    for (const c of f.cells) { add(c.pred); add(c.recon); }
  }
  return [...set];
}
