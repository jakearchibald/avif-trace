import { describe, expect, it } from 'vitest';
import { parseAvif } from '../container/avif.ts';
import { T, V, W } from '../decode/trace-layout.ts';
import { traceDecode } from '../decode/trace.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { example, loadModule } from '../test/load.ts';
import { buildTimeline } from '../timeline.ts';
import { capturedPrediction, intraPrediction, sourceShares } from './intra.ts';
import { blockCopy, copyMatches } from './intrabc.ts';
import { stepMaps } from '../render/overlays.ts';

async function load(name: string): Promise<TraceResult> {
  const mod = await loadModule();
  const avif = parseAvif(example(name));
  const coded = [...avif.colour, ...avif.alpha];
  const traces = coded.map((c) => traceDecode(mod, c.item.data));
  return { avif, coded, traces, timeline: buildTimeline(avif, coded, traces) };
}

describe('intra prediction', () => {
  for (const name of ['fox-content-width.avif', 'mdn-light.avif']) {
    it(`reproduces the decoder's predictions in ${name}`, async () => {
      const res = await load(name);
      const failures: string[] = [];
      let checked = 0;
      res.traces.forEach((trace, image) => {
        const t = trace.arrays[V.TXB];
        for (let i = 0; i < t.length / W.TXB; i++) {
          const o = i * W.TXB;
          if (t[o + T.IS_INTER] || !t[o + T.HAS_PRED]) continue;
          const p = intraPrediction(res, image, i, false);
          if (!p || p.kind === 3) continue;
          const actual = capturedPrediction(res, p)!;
          checked++;
          const bad = p.predicted.findIndex((v, k) => actual[k] >= 0 && actual[k] !== v);
          if (bad >= 0 && failures.length < 10) {
            failures.push(
              `image ${image} txb ${i} plane ${p.plane} ${p.w}×${p.h} at ${p.x},${p.y} kind ${p.kind} mode ${p.mode} angle ${p.angle} filter ${p.filterMode}: pixel ${bad} is ${p.predicted[bad]}, decoder ${actual[bad]}`,
            );
          }
        }
      });
      expect(checked).toBeGreaterThan(1000);
      expect(failures).toEqual([]);
    });
  }

  it('gives weights that sum to one per pixel', async () => {
    const res = await load('fox-content-width.avif');
    const t = res.traces[0].arrays[V.TXB];
    let checked = 0;
    for (let i = 0; i < t.length / W.TXB && checked < 300; i++) {
      const p = intraPrediction(res, 0, i);
      if (!p || p.kind === 3 || p.cfl) continue;
      const n = p.sources.length;
      for (let k = 0; k < p.w * p.h; k++) {
        let sum = 0;
        for (let s = 0; s < n; s++) sum += p.weights![k * n + s];
        expect(sum).toBeCloseTo(1, 4);
      }
      const shares = sourceShares(p);
      expect(shares.reduce((a, b) => a + Math.abs(b), 0)).toBeCloseTo(1, 6);
      checked++;
    }
    expect(checked).toBe(300);
  });

  it('finds the source of every intra block copy', async () => {
    const res = await load('mdn-light.avif');
    const b = res.traces[0].arrays[V.BLOCK];
    let copies = 0;
    for (let i = 0; i < b.length / W.BLOCK; i++) {
      const c = blockCopy(res, 0, i);
      if (!c) continue;
      copies++;
      expect(copyMatches(res, c)).toBe(true);
      // The source was decoded before the copy.
      expect(c.sources.length).toBeGreaterThan(0);
      const own = stepMaps(res, 0).blockStep[i];
      for (const s of c.sources) expect(s.step).toBeLessThan(own);
    }
    expect(copies).toBeGreaterThan(10);
  });
});
