import { useEffect, useState } from 'preact/hooks';
import { FILTER_INTRA_MODES } from '../decode/av1.ts';
import { FILTER_INTRA_TAPS, type IntraPrediction } from '../predict/intra.ts';

const WIDTH = 240;
const INPUT_NAMES = ['above-left', 'above 1', 'above 2', 'above 3', 'above 4', 'left 1', 'left 2'];

/** A patch's seven inputs, as pixel offsets from its top-left. */
const INPUTS: [number, number][] = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [2, -1],
  [3, -1],
  [-1, 0],
  [-1, 1],
];

/**
 * Filter intra predicts in 4×2 patches, in raster order. Each patch's pixels
 * are weighted sums of the same seven pixels above and to the left, which
 * inside the block are earlier patches' predictions.
 */
export function FilterIntra({ p, pixel }: { p: IntraPrediction; pixel: number | null }) {
  const cols = Math.ceil(p.w / 4);
  const rows = Math.ceil(p.h / 2);
  // Default to a patch with earlier patches above and to the left, where the recursion shows.
  const fallback = cols > 1 && rows > 1 ? cols + 1 : 0;
  const [hoverPatch, setHoverPatch] = useState<number | null>(null);
  useEffect(() => setHoverPatch(null), [p]);
  const fromPixel = pixel === null ? null : Math.floor(Math.floor(pixel / p.w) / 2) * cols + Math.floor((pixel % p.w) / 4);
  const patch = hoverPatch ?? fromPixel ?? fallback;
  const pc = (patch % cols) * 4;
  const pr = Math.floor(patch / cols) * 2;
  // The hovered pixel's position within its patch, to highlight its weights.
  const k = pixel !== null && fromPixel === patch ? (Math.floor(pixel / p.w) - pr) * 4 + ((pixel % p.w) - pc) : null;

  const s = Math.max(3, Math.min(14, Math.floor(WIDTH / (p.w + 1))));
  const at = (x: number, y: number) => [(x + 1) * s, (y + 1) * s] as const;
  const taps = FILTER_INTRA_TAPS[p.filterMode];

  const patchAt = (e: MouseEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const x = Math.floor((e.clientX - r.left) / s) - 1;
    const y = Math.floor((e.clientY - r.top) / s) - 1;
    return x >= 0 && y >= 0 && x < p.w && y < p.h ? Math.floor(y / 2) * cols + Math.floor(x / 4) : null;
  };

  return (
    <div class="filter-intra">
      <h3>Filter intra: 4×2 patches</h3>
      <svg
        width={(p.w + 1) * s}
        height={(p.h + 1) * s}
        onMouseMove={(e) => setHoverPatch(patchAt(e))}
        onMouseLeave={() => setHoverPatch(null)}
      >
        <rect class="edge" x={0} y={0} width={(p.w + 1) * s} height={s} />
        <rect class="edge" x={0} y={0} width={s} height={(p.h + 1) * s} />
        {Array.from({ length: cols * rows }, (_, i) => {
          const [x, y] = at((i % cols) * 4, Math.floor(i / cols) * 2);
          return (
            <rect
              key={i}
              class={i === patch ? 'patch on' : i < patch ? 'patch done' : 'patch'}
              x={x}
              y={y}
              width={4 * s}
              height={2 * s}
            />
          );
        })}
        {INPUTS.map(([dx, dy], i) => {
          const x = pc + dx;
          const y = pr + dy;
          const [sx, sy] = at(x, y);
          return (
            <g key={i} class={x < 0 || y < 0 ? 'input outside' : 'input inside'}>
              <rect x={sx + 0.5} y={sy + 0.5} width={s - 1} height={s - 1} />
              {s >= 10 ? (
                <text x={sx + s / 2} y={sy + s / 2 + 3.5} text-anchor="middle">
                  {i}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <p class="muted">
        The block is predicted in 4×2 patches, left to right and top to bottom (patch {patch + 1} of {cols * rows}{' '}
        is outlined; hover to pick another). Each patch’s 8 pixels are weighted sums of the same 7 pixels: the one
        above-left, 4 above and 2 to the left. At the block’s top and left edges those are the block’s neighbours,
        but inside the block they’re earlier patches’ predictions, so the prediction builds on itself and can carry
        gradients and edges across the block.
      </p>
      <p class="muted">
        Key:
        <span class="swatch">
          <i class="outside" />
          neighbours
        </span>
        <span class="swatch">
          <i class="inside" />
          earlier patches
        </span>
        <span class="swatch">
          <i class="done" />
          already predicted
        </span>
      </p>
      <table class="fields filter-taps">
        <thead>
          <tr>
            <th title="Pixel within the patch: column, row">Pixel</th>
            {INPUT_NAMES.map((n, i) => (
              <th key={n} class="num" title={n}>
                {i}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {taps.map((row, i) => (
            <tr key={i} class={i === k ? 'on' : undefined}>
              <td>
                {i & 3}, {i >> 2}
              </td>
              {row.map((t, j) => (
                <td key={j} class="num">
                  {t}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p class="muted">
        {FILTER_INTRA_MODES[p.filterMode]}’s weights, out of 16, for inputs 0–6 (0 above-left, 1–4 above, 5–6 left).
        Each weighted sum is rounded and clamped to the pixel range. The weights hold for every patch, so pixels far
        from the block’s edges depend on its neighbours only through the patches in between.
      </p>
    </div>
  );
}
