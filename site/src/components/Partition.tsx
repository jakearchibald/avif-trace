import { useEffect, useMemo, useRef } from 'preact/hooks';
import { BLOCK_H, BLOCK_SIZES, BLOCK_W, PARTITIONS } from '../decode/av1.ts';
import { B, F, PART, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

type Rect = [number, number, number, number];

/** Each partition type's sub-blocks, as fractions of the square being split. */
const SHAPES: Rect[][] = [
  [[0, 0, 1, 1]],
  [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]],
  [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]],
  [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
  [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 1, 0.5]],
  [[0, 0, 1, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
  [[0, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0, 0.5, 1]],
  [[0, 0, 0.5, 1], [0.5, 0, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
  [0, 1, 2, 3].map((i): Rect => [0, i / 4, 1, 0.25]),
  [0, 1, 2, 3].map((i): Rect => [i / 4, 0, 0.25, 1]),
];

const NOTES = [
  'kept whole',
  'split in two, one above the other',
  'split in two, side by side',
  'split into four squares, each of which can be split again',
  'two squares above, one wide half below',
  'one wide half above, two squares below',
  'two squares on the left, one tall half on the right',
  'one tall half on the left, two squares on the right',
  'split into four horizontal strips',
  'split into four vertical strips',
];

function ShapeIcon({ type, on }: { type: number; on: boolean }) {
  return (
    <svg viewBox="-1 -1 22 22" class={on ? 'on' : undefined}>
      <title>{PARTITIONS[type]}</title>
      {SHAPES[type].map(([x, y, w, h], i) => (
        <rect key={i} x={x * 20} y={y * 20} width={w * 20} height={h * 20} />
      ))}
    </svg>
  );
}

/** The partition nodes containing a block, largest first: how the superblock was split to reach it. */
function chain(res: TraceResult, image: number, block: number) {
  const trace = res.traces[image];
  const b = trace.arrays[V.BLOCK];
  const o = block * W.BLOCK;
  const frame = b[o + B.FRAME];
  const f = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const p = trace.arrays[V.PART];
  const row = b[o + B.MI_ROW];
  const col = b[o + B.MI_COL];
  const nodes: { row: number; col: number; size: number; partition: number }[] = [];
  for (let i = f[V.PART] / W.PART; i < f[F.ENDS + V.PART] / W.PART; i++) {
    const q = i * W.PART;
    if (p[q + PART.SYM_START] > b[o + B.SYM_START]) break;
    const size = BLOCK_W[p[q + PART.BSIZE]] / 4;
    const r = p[q + PART.MI_ROW];
    const c = p[q + PART.MI_COL];
    if (row >= r && row < r + size && col >= c && col < c + size) {
      nodes.push({ row: r, col: c, size, partition: p[q + PART.PARTITION] });
    }
  }
  // Earlier superblocks never contain the block, but nodes nested in a
  // finished sibling can't either, so this is just the path, outermost first.
  nodes.sort((a, z) => z.size - a.size);
  return { nodes, frame, row, col };
}

const SIZE = 160;

export function Partition({ res, image, block }: { res: TraceResult; image: number; block: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const info = useMemo(() => chain(res, image, block), [res, image, block]);
  const b = res.traces[image].arrays[V.BLOCK];
  const o = block * W.BLOCK;
  const root = info.nodes[0];

  useEffect(() => {
    const c = ref.current;
    if (!c || !root) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = SIZE * dpr;
    c.height = SIZE * dpr;
    c.style.width = `${SIZE}px`;
    c.style.height = `${SIZE}px`;
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    const s = SIZE / root.size;
    const place = (r: number, col: number, w: number, h: number) =>
      [(col - root.col) * s, (r - root.row) * s, w * s, h * s] as const;
    ctx.fillStyle = '#16181d';
    ctx.fillRect(0, 0, SIZE, SIZE);
    // Blocks already decoded in this superblock, then this one.
    for (let k = 0; k <= block; k++) {
      const q = k * W.BLOCK;
      if (b[q + B.FRAME] !== info.frame) continue;
      const r = b[q + B.MI_ROW];
      const col = b[q + B.MI_COL];
      if (r < root.row || r >= root.row + root.size || col < root.col || col >= root.col + root.size) continue;
      const [x, y, w, h] = place(r, col, BLOCK_W[b[q + B.BSIZE]] / 4, BLOCK_H[b[q + B.BSIZE]] / 4);
      ctx.fillStyle = k === block ? 'rgba(255, 220, 0, 0.5)' : '#2c3140';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#5a6070';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    }
    // The path's nodes, nested.
    info.nodes.forEach((n, i) => {
      const [x, y, w] = place(n.row, n.col, n.size, n.size);
      ctx.strokeStyle = i === info.nodes.length - 1 ? '#ffdc00' : '#5ea2ff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x + 1, y + 1, w - 2, w - 2);
    });
  }, [info]);

  if (!root) return null;
  const last = info.nodes[info.nodes.length - 1];
  return (
    <div class="partition">
      <h3>Partitioning</h3>
      <p>
        Each superblock is split recursively, one partition symbol per square, until the blocks fit the picture’s
        detail. Small blocks cost more symbols but follow edges better.
      </p>
      <div class="partition-body">
        <canvas ref={ref} />
        <ol class="path">
          {info.nodes.map((n, i) => (
            <li key={i}>
              {n.size * 4}×{n.size * 4}: <strong>{PARTITIONS[n.partition]}</strong>
            </li>
          ))}
          <li>
            This block: {BLOCK_SIZES[b[o + B.BSIZE]]}
          </li>
        </ol>
      </div>
      <div class="shapes">
        {SHAPES.map((_, t) => (
          <ShapeIcon key={t} type={t} on={t === last.partition} />
        ))}
      </div>
      <p class="muted">
        Its {last.size * 4}×{last.size * 4} square was {PARTITIONS[last.partition]}: {NOTES[last.partition]}. The blue
        squares are the path from the superblock; the four-way and three-way shapes save a level of splitting.
      </p>
    </div>
  );
}
