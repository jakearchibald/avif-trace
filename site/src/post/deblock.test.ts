import { describe, expect, it } from 'vitest';
import { parseAvif } from '../container/avif.ts';
import { F, V, W } from '../decode/trace-layout.ts';
import { traceDecode } from '../decode/trace.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { example, loadModule } from '../test/load.ts';
import { buildTimeline } from '../timeline.ts';
import { edgeLine } from './deblock.ts';

async function load(name: string): Promise<TraceResult> {
  const mod = await loadModule();
  const avif = parseAvif(example(name));
  const coded = [...avif.colour, ...avif.alpha];
  const traces = coded.map((c) => traceDecode(mod, c.item.data));
  return { avif, coded, traces, timeline: buildTimeline(avif, coded, traces) };
}

describe('deblocking', () => {
  for (const name of ['fox-content-width.avif', 'mdn-light.avif']) {
    it(`predicts which pixels each edge filter changes in ${name}`, async () => {
      const res = await load(name);
      let lines = 0;
      let consistent = 0;
      const reach: Record<number, number> = { 0: 0, 4: 2, 5: 2, 7: 3, 13: 6 };
      res.traces.forEach((trace, image) => {
        const fr = trace.arrays[V.FRAME];
        for (let frame = 0; frame < fr.length / W.FRAME; frame++) {
          const f = fr.subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
          for (let i = f[V.EDGE] / W.EDGE; i < f[F.ENDS + V.EDGE] / W.EDGE; i++) {
            for (let k = 0; k < 4; k++) {
              const l = edgeLine(res, image, frame, i, k);
              if (!l || l.before[8] === null) continue;
              lines++;
              // Changes may come from neighbouring edges too, so only check
              // the pixels this edge's chosen filter can't reach stay put
              // next to it, and that a rejected line's inner pixels don't move.
              const r = reach[l.taps];
              const moved = (j: number) => l.before[j] !== l.after[j];
              let ok = true;
              if (l.taps === 0 && (moved(7) || moved(8))) ok = false;
              if (r && r < 6 && (moved(7 - r) && moved(8 + r))) ok = false;
              if (ok) consistent++;
            }
          }
        }
      });
      expect(lines).toBeGreaterThan(1000);
      expect(consistent / lines).toBeGreaterThan(0.97);
    });
  }
});
