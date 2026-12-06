import { describe, expect, it } from 'vitest';
import { parseAvif } from './container/avif.ts';
import { V, W } from './decode/trace-layout.ts';
import { traceDecode } from './decode/trace.ts';
import type { TraceResult } from './decode/trace-protocol.ts';
import { symbolDistribution } from './inspect.ts';
import { example, loadModule } from './test/load.ts';
import { buildTimeline, symbolBits } from './timeline.ts';

async function load(name: string): Promise<TraceResult> {
  const mod = await loadModule();
  const avif = parseAvif(example(name));
  const coded = [...avif.colour, ...avif.alpha];
  const traces = coded.map((c) => traceDecode(mod, c.item.data));
  return { avif, coded, traces, timeline: buildTimeline(avif, coded, traces) };
}

describe('symbol distributions', () => {
  for (const name of ['fox-content-width.avif', 'mdn-light.avif']) {
    it(`account for the symbols' cost in ${name}`, async () => {
      const res = await load(name);
      let model = 0;
      let actual = 0;
      res.traces.forEach((trace, image) => {
        const n = trace.arrays[V.SYM].length / W.SYM;
        for (let i = 0; i < n; i++) {
          const value = trace.arrays[V.SYM][i * W.SYM + 1];
          const d = symbolDistribution(res, image, i);
          if (d.probs) {
            expect(d.probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
            model += -Math.log2(d.probs[value]);
          } else {
            model += d.literalBits ?? 0;
          }
          actual += symbolBits(trace, i);
        }
      });
      // The model approximates the decoder's minimum probabilities, and
      // tell_frac rounds, so it's close but not exact.
      expect(Math.abs(model - actual) / actual).toBeLessThan(0.01);
    });
  }
});
