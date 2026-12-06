import type { Item } from '../container/avif.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { type Affine, compose, transforms } from '../render/scene.ts';

const BOX = 220;

/**
 * Where a grid's cells go. Cells are coded as separate images of the same
 * size, laid out row by row, and the grid's output size crops the right and
 * bottom edges.
 */
export function GridLayout({ res, item }: { res: TraceResult; item: Item }) {
  const { avif } = res;
  const grids = [
    { grid: avif.grid, images: avif.colour, label: 'colour' },
    { grid: avif.alphaGrid, images: avif.alpha, label: 'alpha' },
    { grid: avif.gainMap?.grid, images: avif.gainMap?.images ?? [], label: 'gain map' },
  ];
  // A grid item itself, or one of its cells.
  const g =
    item.type === 'grid'
      ? grids[item === avif.primary ? 0 : item === avif.gainMap?.item ? 2 : 1]
      : grids.find((x) => x.grid && x.images.some((c) => c.item === item));
  if (!g?.grid) return null;
  const grid = g.grid;
  const index = res.coded.findIndex((c) => c.item === g.images[0].item);
  const size = res.timeline.sections[index]?.frames[0];
  const cw = size?.width ?? grid.outputWidth / grid.columns;
  const ch = size?.height ?? grid.outputHeight / grid.rows;
  const fullW = cw * grid.columns;
  const fullH = ch * grid.rows;
  const s = BOX / Math.max(fullW, fullH);
  return (
    <div class="grid-layout">
      <h3>Grid</h3>
      <svg viewBox={`-1 -1 ${fullW * s + 2} ${fullH * s + 2}`} width={fullW * s + 2} height={fullH * s + 2}>
        {g.images.map((c, i) => {
          const r = c.cell?.row ?? Math.floor(i / grid.columns);
          const col = c.cell?.column ?? i % grid.columns;
          return (
            <g key={i} class={c.item === item ? 'on' : undefined}>
              <rect x={col * cw * s} y={r * ch * s} width={cw * s} height={ch * s} />
              <text x={(col + 0.5) * cw * s} y={(r + 0.5) * ch * s + 4} text-anchor="middle">
                {c.item.id}
              </text>
            </g>
          );
        })}
        <rect class="output" x={0} y={0} width={grid.outputWidth * s} height={grid.outputHeight * s} />
      </svg>
      <p class="muted">
        This {g.label} image is a {grid.columns}×{grid.rows} grid of {cw}×{ch} cells, each its own AV1 image (labelled by
        item ID; this one is highlighted). The dashed line is the {grid.outputWidth}×{grid.outputHeight} output
        {grid.outputWidth < fullW || grid.outputHeight < fullH ? ': cells past it are cropped' : ''}. Grids let encoders and decoders work on big images in pieces, but each cell is compressed
        on its own, so edges between them can show.
      </p>
    </div>
  );
}

/** Clean aperture, rotation and mirroring, drawn on a letter so the orientation is visible. */
export function TransformDiagram({ res, op }: { res: TraceResult; op: 'clap' | 'irot' | 'imir' }) {
  const { avif } = res;
  const w = avif.props.width;
  const h = avif.props.height;
  const ts = transforms(avif, [w, h]);
  const i = ts.findIndex((t) => t.op === op);
  if (i < 0) return null;
  const before = i ? ts[i - 1].size : [w, h];
  const t = ts[i];
  const s = 100 / Math.max(before[0], before[1], t.size[0], t.size[1]);
  const glyph = (tw: number, th: number, m: Affine) => (
    <g transform={`matrix(${m[0]} ${m[3]} ${m[1]} ${m[4]} ${m[2] * s} ${m[5] * s})`}>
      <rect class="frame" width={tw * s} height={th * s} />
      <text x={(tw * s) / 2} y={(th * s) / 2 + 12} text-anchor="middle" font-size={Math.min(tw, th) * s * 0.7}>
        F
      </text>
    </g>
  );
  if (op === 'clap') {
    const [x0, y0] = [-t.m[2], -t.m[5]];
    return (
      <figure class="transform-diagram">
        <svg viewBox={`-2 -2 ${before[0] * s + 4} ${before[1] * s + 4}`} width={before[0] * s + 4} height={before[1] * s + 4}>
          <rect class="frame" width={before[0] * s} height={before[1] * s} />
          <rect class="crop" x={x0 * s} y={y0 * s} width={t.size[0] * s} height={t.size[1] * s} />
        </svg>
        <figcaption>
          {before[0]}×{before[1]} cropped to {t.size[0]}×{t.size[1]} at {x0}, {y0}
        </figcaption>
      </figure>
    );
  }
  // The letter starts upright at the size after any crop, and earlier rotation or mirroring is already applied to it.
  const start = ts[0].op === 'clap' ? 1 : 0;
  const base = start ? ts[0].size : [w, h];
  let m: Affine = [1, 0, 0, 0, 1, 0];
  for (let k = start; k < i; k++) m = compose(ts[k].m, m);
  return (
    <figure class="transform-diagram">
      <div class="before-after">
        <svg viewBox={`-2 -2 ${before[0] * s + 4} ${before[1] * s + 4}`} width={before[0] * s + 4} height={before[1] * s + 4}>
          {glyph(base[0], base[1], m)}
        </svg>
        <span class="arrow">→</span>
        <svg viewBox={`-2 -2 ${t.size[0] * s + 4} ${t.size[1] * s + 4}`} width={t.size[0] * s + 4} height={t.size[1] * s + 4}>
          {glyph(base[0], base[1], compose(t.m, m))}
        </svg>
      </div>
      <figcaption>
        {op === 'irot'
          ? `Rotated ${(avif.props.irot ?? 0) * 90}° anticlockwise`
          : `Mirrored ${avif.props.imir === 1 ? 'left to right' : 'top to bottom'}`}
      </figcaption>
    </figure>
  );
}
