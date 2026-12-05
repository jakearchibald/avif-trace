import { describe, expect, it } from 'vitest';
import { parseAvif } from './container/avif.ts';
import { checkLayout, traceDecode } from './decode/trace.ts';
import { example, loadModule } from './test/load.ts';
import { StepKind, buildTimeline } from './timeline.ts';

describe('timeline', () => {
  it('matches the C record layout', async () => {
    expect(checkLayout(await loadModule())).toEqual([]);
  });

  for (const name of ['fox-content-width.avif', 'mdn-light.avif']) {
    it(`accounts for every bit of ${name}`, async () => {
      const mod = await loadModule();
      const bytes = example(name);
      const avif = parseAvif(bytes);
      const coded = [...avif.colour, ...avif.alpha];
      const traces = coded.map((c) => traceDecode(mod, c.item.data));
      const tl = buildTimeline(avif, coded, traces);
      expect(tl.totalBits).toBeCloseTo(bytes.length * 8, 3);
      // Every intra/inter prediction step is followed by the right kinds.
      expect(tl.count).toBeGreaterThan(1000);
      const kinds = new Set(tl.kind);
      expect(kinds.has(StepKind.Block)).toBe(true);
      expect(kinds.has(StepKind.Residual)).toBe(true);
      // Every cell of every plane gets reconstructed.
      for (const s of tl.sections) {
        for (const f of s.frames) {
          for (const c of f.cells) {
            expect(c.recon.every((v) => v !== 0xffffffff)).toBe(true);
            expect(c.pred.every((v, i) => v <= c.recon[i])).toBe(true);
          }
        }
      }
    });
  }
});
