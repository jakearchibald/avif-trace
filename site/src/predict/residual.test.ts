import { describe, expect, it } from 'vitest';
import { parseAvif } from '../container/avif.ts';
import { V, W } from '../decode/trace-layout.ts';
import { traceDecode } from '../decode/trace.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { colourInfo } from '../render/colour.ts';
import { TX_TYPES } from '../decode/av1.ts';
import { example, loadModule } from '../test/load.ts';
import { buildTimeline } from '../timeline.ts';
import { decodedResidual, partialResidual, residualOf, scanOrder } from './residual.ts';

async function load(name: string): Promise<TraceResult> {
  const mod = await loadModule();
  const avif = parseAvif(example(name));
  const coded = [...avif.colour, ...avif.alpha];
  const traces = coded.map((c) => traceDecode(mod, c.item.data));
  return { avif, coded, traces, timeline: buildTimeline(avif, coded, traces) };
}

describe('residual', () => {
  for (const name of ['fox-content-width.avif', 'mdn-light.avif']) {
    it(`sums the basis patterns to the decoder's residual in ${name}`, async () => {
      const res = await load(name);
      const bd = colourInfo(res).bitDepth;
      const worst = new Map<string, number>();
      let checked = 0;
      res.traces.forEach((trace, image) => {
        const t = trace.arrays[V.TXB];
        for (let i = 0; i < t.length / W.TXB; i++) {
          const r = residualOf(res, image, i);
          if (!r) continue;
          const actual = decodedResidual(res, r, bd);
          if (!actual) continue;
          const ours = partialResidual(r);
          checked++;
          const key = `${r.w}×${r.h} ${TX_TYPES[r.txType]}`;
          actual.forEach((a, k) => {
            if (a === null) return;
            const d = Math.abs(ours[k] - a);
            worst.set(key, Math.max(worst.get(key) ?? 0, d));
          });
        }
      });
      // libaom rounds at each stage, so allow a level either way.
      const bad = [...worst].filter(([, d]) => d > 1).map(([k, d]) => `${k}: off by ${d.toFixed(2)}`);
      expect(checked).toBeGreaterThan(1000);
      expect(bad).toEqual([]);
    });
  }

  it('generates the scan orders libaom uses', async () => {
    let checked = 0;
    for (const name of ['fox-content-width.avif', 'mdn-light.avif']) {
      const res = await load(name);
      res.traces.forEach((trace, image) => {
        for (let i = 0; i < trace.arrays[V.TXB].length / W.TXB; i++) {
          const r = residualOf(res, image, i);
          if (!r) continue;
          const scan = scanOrder(r.codedW, r.codedH, r.txType);
          for (const c of r.coefs) {
            expect(scan[c.scan]).toBe(c.u * r.codedH + c.v);
            checked++;
          }
        }
      });
    }
    expect(checked).toBeGreaterThan(10000);
  });
});
