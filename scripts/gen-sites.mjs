// Generates site/src/decode/libaom-sites.json: the source text of every libaom
// line that reads from the bitstream, keyed by "file:line". The trace records
// reads by call site, and this turns them back into something readable.
// Run after changing the libaom version or patch.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../codecs/aom/src/libaom/', import.meta.url).pathname;
const dirs = ['av1/decoder', 'aom_dsp'];
const out = {};
const pattern = /\baom_(rb_)?read\w*\s*\(/;
for (const dir of dirs) {
  for (const file of readdirSync(join(root, dir))) {
    if (!file.endsWith('.c')) continue;
    const lines = readFileSync(join(root, dir, file), 'utf8').split('\n');
    lines.forEach((text, i) => {
      if (!pattern.test(text)) return;
      // Join continuation lines of a statement split across lines.
      let full = text.trim();
      let last = i;
      for (let j = i + 1; j < lines.length && !/[;{]\s*$/.test(full) && j < i + 4; j++) {
        full += ' ' + lines[j].trim();
        last = j;
      }
      // Also the previous line, if this is a continuation (assignment target).
      const prev = lines[i - 1]?.trim() ?? '';
      if (prev && !/[;{}]\s*$/.test(prev) && !prev.startsWith('//') && !prev.startsWith('#')) full = prev + ' ' + full;
      // Clang gives a multi-line macro call the line of its last line, so key
      // every line of the statement.
      for (let j = i; j <= last; j++) out[`${file}:${j + 1}`] ??= full.replace(/\s+/g, ' ');
    });
  }
}
writeFileSync(new URL('../site/src/decode/libaom-sites.json', import.meta.url), JSON.stringify(out, null, 0) + '\n');
console.log(Object.keys(out).length, 'sites');
