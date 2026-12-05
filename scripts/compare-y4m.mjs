// Compares the tracing decoder's output with a y4m (e.g. from avifdec).
import { readFileSync } from 'node:fs';
import createTraceModule from '../codecs/aom/trace.js';
const { parseAvif } = await import('../site/src/container/avif.ts');
const { traceDecode } = await import('../site/src/decode/trace.ts');
const [avifPath, y4mPath, role = 'colour'] = process.argv.slice(2);
const avif = parseAvif(new Uint8Array(readFileSync(avifPath)));
const mod = await createTraceModule({ wasmBinary: readFileSync(new URL('../codecs/aom/trace.wasm', import.meta.url)) });
const tr = traceDecode(mod, (role === 'alpha' ? avif.alpha : avif.colour)[0].item.data);
const y4m = readFileSync(y4mPath);
const headerEnd = y4m.indexOf(10);
const frameStart = y4m.indexOf(10, headerEnd + 1) + 1;
let off = frameStart;
const out = tr.frames[tr.outputs.at(-1)].stages[7] ?? tr.frames.at(-1).stages[5];
for (const [i, p] of out.entries()) {
  let diff = 0, max = 0;
  for (let k = 0; k < p.data.length; k++) {
    const d = Math.abs(p.data[k] - y4m[off + k]);
    if (d) { diff++; max = Math.max(max, d); }
  }
  console.log(`plane ${i} ${p.width}x${p.height}: ${diff} differing samples (max ${max})`);
  off += p.data.length;
}
