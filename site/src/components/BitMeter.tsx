import { useComputed } from '@preact/signals';
import { CATEGORY_LABELS, CATEGORY_ORDER, type Category } from '../decode/names.ts';
import { formatBits } from '../inspect.ts';
import { step, timeline } from '../state.ts';
import { bitsUpTo } from '../timeline.ts';

export const CATEGORY_COLOURS: Record<Category, string> = {
  container: '#8a8f98',
  obu: '#a68b5b',
  sequence: '#c7a14a',
  frame: '#e0c060',
  'tile-info': '#9c8f6a',
  partition: '#5b8bd9',
  mode: '#4ab0d9',
  palette: '#f0c000',
  motion: '#50c8ff',
  tx: '#4ad9c0',
  coefficients: '#d9584a',
  quant: '#d98f4a',
  filters: '#5bbf7a',
  entropy: '#7a6fd9',
  padding: '#555a63',
  metadata: '#b07ad9',
};

export function BitMeter() {
  const data = useComputed(() => {
    const tl = timeline.value;
    if (!tl) return null;
    const used = bitsUpTo(tl, step.value);
    const totals = bitsUpTo(tl, tl.count - 1);
    return { used, totals, total: tl.totalBits, sum: used.reduce((a, b) => a + b, 0) };
  });
  const d = data.value;
  if (!d) return <div class="bit-meter empty" />;
  return (
    <div class="bit-meter">
      <div class="bit-summary">
        <strong>{formatBits(d.sum)}</strong> of {formatBits(d.total)} read ({((d.sum / d.total) * 100).toFixed(1)}%)
        <span class="note"> · entropy-coded bits are fractional, to ⅛ bit</span>
      </div>
      <div class="bit-bar">
        {CATEGORY_ORDER.map((c, i) =>
          d.totals[i] > 0 ? (
            <div
              key={c}
              class="bit-cat"
              style={{ width: `${(d.totals[i] / d.total) * 100}%` }}
              title={`${CATEGORY_LABELS[c]}: ${formatBits(d.used[i])} of ${formatBits(d.totals[i])}`}
            >
              <div style={{ width: `${(d.used[i] / d.totals[i]) * 100}%`, background: CATEGORY_COLOURS[c] }} />
            </div>
          ) : null,
        )}
      </div>
      <ul class="bit-legend">
        {CATEGORY_ORDER.map((c, i) =>
          d.totals[i] > 0 ? (
            <li key={c}>
              <i style={{ background: CATEGORY_COLOURS[c] }} />
              {CATEGORY_LABELS[c]} <span>{formatBits(d.used[i])}</span>
            </li>
          ) : null,
        )}
      </ul>
    </div>
  );
}
