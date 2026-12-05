// Quick manual check: trace an AVIF in Node and print a summary.
import { readFileSync } from 'node:fs';
import createTraceModule from '../codecs/aom/trace.js';
const { parseAvif } = await import('../site/src/container/avif.ts');
const { traceDecode, checkLayout } = await import('../site/src/decode/trace.ts');
const file = process.argv[2];
const bytes = new Uint8Array(readFileSync(file));
const avif = parseAvif(bytes);
console.log('size', avif.props, 'colour items', avif.colour.length, 'alpha', avif.alpha.length, avif.warnings);
const mod = await createTraceModule({ wasmBinary: readFileSync(new URL('../codecs/aom/trace.wasm', import.meta.url)) });
console.log('layout', checkLayout(mod));
for (const img of [...avif.colour, ...avif.alpha]) {
  const t0 = performance.now();
  const tr = traceDecode(mod, img.item.data);
  console.log(img.role, 'decoded in', Math.round(performance.now() - t0), 'ms');
  console.log(' sites', tr.sites.length, 'frames', tr.frames.length, 'outputs', tr.outputs);
  console.log(' lens', tr.arrays.map((a) => a.length));
  const f = tr.frames[0];
  console.log(' stages', f.stages.map((s) => s ? s.map((p) => `${p.width}x${p.height}`).join(',') : '-'));
}
{
  const tr = traceDecode(mod, avif.colour[0].item.data);
  const fr = tr.arrays[12];
  console.log('frame rec', Array.from(fr.slice(0, 100)).join(','));
  console.log('stages', tr.frames[0].stages.map((s) => (s ? s.length : '-')));
}
