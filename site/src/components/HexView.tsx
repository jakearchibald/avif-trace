import { useComputed } from '@preact/signals';
import { itemToFile, symbolByte } from '../inspect.ts';
import { result, step } from '../state.ts';
import { StepKind } from '../timeline.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

const ROWS = 10;

/** The file byte range a step read, and whether it's exact. */
function byteRange(res: TraceResult, s: number): { start: number; end: number; approx: boolean } | null {
  const tl = res.timeline;
  const ref = tl.ref[s];
  switch (tl.kind[s]) {
    case StepKind.Box: {
      const b = tl.containerBoxes[ref];
      return { start: b.start, end: b.end, approx: false };
    }
    case StepKind.ItemData: {
      const e = res.avif.items.get(ref)?.extents[0];
      return e ? { start: e.offset, end: e.offset + e.length, approx: false } : null;
    }
    case StepKind.Obu: {
      const section = tl.sections[tl.image[s]];
      const obu = section.obus[ref];
      const item = section.coded.item;
      return { start: itemToFile(item, obu.start), end: itemToFile(item, obu.end - 1) + 1, approx: false };
    }
    default: {
      const a = tl.symStart[s];
      const b = tl.symEnd[s];
      if (a < 0 || b <= a) return null;
      const start = symbolByte(res, tl.image[s], a - 1) ?? symbolByte(res, tl.image[s], a);
      const end = symbolByte(res, tl.image[s], b - 1);
      if (start === undefined || end === undefined) return null;
      return { start, end: end + 1, approx: true };
    }
  }
}

export function HexView() {
  const view = useComputed(() => {
    const res = result.value;
    if (!res) return null;
    const range = byteRange(res, Math.min(step.value, res.timeline.count - 1));
    if (!range) return null;
    const bytes = res.avif.bytes;
    const first = Math.max(0, Math.floor(range.start / 16) - 1) * 16;
    const rows: { offset: number; cells: { hex: string; on: boolean }[]; ascii: string }[] = [];
    for (let r = 0; r < ROWS && first + r * 16 < bytes.length; r++) {
      const offset = first + r * 16;
      const cells = [];
      let ascii = '';
      for (let i = 0; i < 16 && offset + i < bytes.length; i++) {
        const v = bytes[offset + i];
        cells.push({ hex: v.toString(16).padStart(2, '0'), on: offset + i >= range.start && offset + i < range.end });
        ascii += v >= 32 && v < 127 ? String.fromCharCode(v) : '·';
      }
      rows.push({ offset, cells, ascii });
    }
    return { range, rows };
  });
  const v = view.value;
  if (!v) return <section class="hex empty"><p class="muted">No bytes for this step.</p></section>;
  return (
    <section class="hex">
      <h2>
        Bytes {v.range.start}–{v.range.end - 1}
        {v.range.approx ? <span class="muted"> (approximate: the arithmetic decoder reads ahead)</span> : null}
      </h2>
      <pre>
        {v.rows.map((r) => (
          <div key={r.offset}>
            <span class="off">{r.offset.toString(16).padStart(8, '0')}</span>{' '}
            {r.cells.map((c, i) => (
              <span key={i} class={c.on ? 'on' : undefined}>
                {c.hex}{' '}
              </span>
            ))}
            <span class="ascii">{r.ascii}</span>
          </div>
        ))}
      </pre>
    </section>
  );
}
