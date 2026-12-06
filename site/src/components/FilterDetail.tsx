import { useComputed } from '@preact/signals';
import { F, GRAIN, STAGE, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { referenceStage, stageBefore } from '../predict/inter.ts';
import { stagePixels } from '../predict/intrabc.ts';
import { CDEF_ANGLES, CDEF_DIRECTIONS, cdefBlockAt, strongestCdefBlock } from '../post/cdef.ts';
import { busiestEdge, edgeAt, type EdgeLine, edgeLine } from '../post/deblock.ts';
import { restorationUnitAt } from '../post/restoration.ts';
import { framesAt } from '../render/scene.ts';
import { hoverPos, planeView, step } from '../state.ts';
import { Preview, Taps } from './Preview.tsx';
import { frameAtPoint } from './Viewer.tsx';

type Rect = [number, number, number, number];

/** The luma position under the pointer, if it's over this step's frame. */
function usePointer(res: TraceResult, image: number) {
  return useComputed(() => {
    const h = hoverPos.value;
    if (!h) return null;
    const draws = framesAt(res, Math.min(step.value, res.timeline.count - 1), planeView.value);
    const hit = frameAtPoint(res, draws, h.x, h.y);
    return hit && hit.draw.image === image ? { x: Math.floor(hit.x), y: Math.floor(hit.y) } : null;
  });
}

function centred(x: number, y: number, size: number): Rect {
  return [x - size / 2, y - size / 2, size, size];
}

// --- Deblocking

function EdgePlot({ line }: { line: EdgeLine }) {
  const Wd = 320;
  const H = 110;
  const vals = [...line.before, ...line.after].filter((v): v is number => v !== null);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals, lo + 1);
  const X = (i: number) => 10 + (i / 15) * (Wd - 20);
  const Y = (v: number) => H - 18 - ((v - lo) / (hi - lo)) * (H - 30);
  const path = (vs: (number | null)[]) =>
    vs.map((v, i) => (v === null ? '' : `${i && vs[i - 1] !== null ? 'L' : 'M'}${X(i)},${Y(v)}`)).join('');
  const reach = { 0: 0, 4: 2, 5: 2, 7: 3, 13: 6 }[line.taps] ?? 0;
  return (
    <svg class="edge-plot" viewBox={`0 0 ${Wd} ${H}`} width={Wd} height={H}>
      {reach ? <rect class="reach" x={X(8 - reach - 0.5)} width={X(reach * 2) - X(0)} y={4} height={H - 22} /> : null}
      <line class="edge" x1={X(7.5)} x2={X(7.5)} y1={4} y2={H - 18} />
      <path class="before" d={path(line.before)} />
      <path class="after" d={path(line.after)} />
      {line.after.map((v, i) => (v === null ? null : <circle key={i} class="after" cx={X(i)} cy={Y(v)} r={2} />))}
      {['p7', 'p3', 'p0', 'q0', 'q3', 'q7'].map((l) => {
        const i = l[0] === 'p' ? 7 - Number(l[1]) : 8 + Number(l[1]);
        return (
          <text key={l} x={X(i)} y={H - 4} text-anchor="middle">
            {l}
          </text>
        );
      })}
    </svg>
  );
}

function Deblock({ res, image, frame, dir, rows }: { res: TraceResult; image: number; frame: number; dir: number; rows: [number, number] }) {
  const pointer = usePointer(res, image);
  const p = pointer.value;
  let index = p ? edgeAt(res, image, frame, dir, p.x, p.y) : -1;
  let along = 0;
  if (index < 0) {
    index = busiestEdge(res, image, frame, dir, rows[0], rows[1]);
  } else if (p) {
    const e = res.traces[image].arrays[V.EDGE];
    along = Math.max(0, Math.min(3, dir === 0 ? p.y - e[index * W.EDGE + 2] : p.x - e[index * W.EDGE + 1]));
  }
  const line = index >= 0 ? edgeLine(res, image, frame, index, along) : null;
  if (!line) {
    return <p class="muted">{p ? 'No filtered edge here. ' : ''}Hover near a block edge to see it filtered.</p>;
  }
  const L = line.limits;
  const p0 = line.before[7] ?? 0;
  const q0 = line.before[8] ?? 0;
  const p1 = line.before[6] ?? 0;
  const q1 = line.before[9] ?? 0;
  const step_ = Math.abs(p0 - q0) * 2 + Math.floor(Math.abs(p1 - q1) / 2);
  const result = !line.mask
    ? 'Left alone: the difference is too big to be a blocking artefact, so it’s probably a real edge.'
    : line.taps === 4
      ? line.hev
        ? 'Filtered with the narrow filter, only p0 and q0, as the pixels next to the edge vary a lot.'
        : 'Filtered with the narrow filter (p1…q1): the sides aren’t flat enough for a long one.'
      : `Both sides are flat, so it’s smoothed with the ${line.taps}-tap filter, changing ${line.taps === 13 ? 6 : line.taps === 7 ? 3 : 2} pixels each side.`;
  return (
    <>
      <p>
        {p ? 'At the pointer' : 'The most-changed edge in this row'}: a {dir === 0 ? 'vertical' : 'horizontal'} edge at{' '}
        {line.x}, {line.y}, filter level {line.level}. One line of pixels across it, before (grey) and after (blue):
      </p>
      <EdgePlot line={line} />
      <ul class="notes">
        <li class={step_ <= L.blimit ? undefined : 'fail'}>
          Step across the edge: 2|p0−q0| + |p1−q1|/2 = {step_} {step_ <= L.blimit ? '≤' : '>'} {L.blimit}
        </li>
        <li class={line.mask || step_ > L.blimit ? undefined : 'fail'}>
          Each side is smooth: neighbouring differences ≤ {L.limit}
        </li>
        {line.length > 4 ? <li class={line.flat ? undefined : 'fail'}>Flat near the edge (within {L.flatThresh} of p0 and q0)</li> : null}
        {line.length === 14 ? <li class={line.flat2 ? undefined : 'fail'}>Flat further out too (p4…p6, q4…q6)</li> : null}
      </ul>
      <p>{result}</p>
      <p class="muted">
        Transforms are coded independently, so their edges can step. The level sets how big a step counts as an artefact
        rather than detail; blocks with larger transforms allow longer filters.
      </p>
    </>
  );
}

// --- CDEF

function Compass({ dir }: { dir: number }) {
  return (
    <svg class="compass" viewBox="-30 -30 60 60" width={60} height={60}>
      <circle r={28} />
      {CDEF_ANGLES.map((a, d) => {
        const r = (a * Math.PI) / 180;
        const x = Math.cos(r) * 24;
        const y = -Math.sin(r) * 24;
        return <line key={d} class={d === dir ? 'on' : undefined} x1={-x} y1={-y} x2={x} y2={y} />;
      })}
    </svg>
  );
}

function TapGrid({ dir, pri }: { dir: number; pri: number }) {
  // Secondary taps can land on primary ones; both then apply.
  const cells = new Map<string, { pri: number; sec: number }>();
  const put = (dy: number, dx: number, kind: 'pri' | 'sec', w: number) => {
    const c = cells.get(`${dy},${dx}`) ?? { pri: 0, sec: 0 };
    c[kind] += w;
    cells.set(`${dy},${dx}`, c);
  };
  const pw = pri & 1 ? [3, 3] : [4, 2];
  CDEF_DIRECTIONS[dir].forEach(([dy, dx], k) => {
    put(dy, dx, 'pri', pw[k]);
    put(-dy, -dx, 'pri', pw[k]);
  });
  for (const d of [(dir + 2) & 7, (dir + 6) & 7]) {
    CDEF_DIRECTIONS[d].forEach(([dy, dx], k) => {
      put(dy, dx, 'sec', [2, 1][k]);
      put(-dy, -dx, 'sec', [2, 1][k]);
    });
  }
  const S = 14;
  return (
    <svg class="tap-grid" viewBox={`0 0 ${5 * S} ${5 * S}`} width={5 * S} height={5 * S}>
      {Array.from({ length: 25 }, (_, i) => {
        const dy = Math.floor(i / 5) - 2;
        const dx = (i % 5) - 2;
        const c = cells.get(`${dy},${dx}`);
        const kind = dx === 0 && dy === 0 ? 'centre' : !c ? undefined : c.pri && c.sec ? 'both' : c.pri ? 'pri' : 'sec';
        return (
          <g key={i}>
            <rect class={kind} x={(dx + 2) * S} y={(dy + 2) * S} width={S - 1} height={S - 1}>
              {c ? <title>{[c.pri && `primary ${c.pri}`, c.sec && `secondary ${c.sec}`].filter(Boolean).join(', ')}</title> : null}
            </rect>
            {c ? (
              <text x={(dx + 2.5) * S - 0.5} y={(dy + 2.5) * S + 3} text-anchor="middle">
                {c.pri || c.sec}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function Cdef({ res, image, frame, rows }: { res: TraceResult; image: number; frame: number; rows: [number, number] }) {
  const pointer = usePointer(res, image);
  const p = pointer.value;
  const blk = (p && cdefBlockAt(res, image, frame, p.x, p.y)) || (p ? null : strongestCdefBlock(res, image, frame, rows[0], rows[1]));
  if (!blk) return <p class="muted">{p ? 'CDEF is off for this 8×8 block (it has no residual, or the strength is zero). ' : ''}Hover the image to pick an 8×8 block.</p>;
  const area = centred(blk.x + 4, blk.y + 4, 16);
  return (
    <>
      <p>
        {p ? 'The 8×8 block at the pointer' : 'The most strongly filtered block in this row'} ({blk.x}, {blk.y}). Its
        dominant direction is {((CDEF_ANGLES[blk.dir] % 180) + 180) % 180}°, found by testing which of 8 directions its pixels vary least along.
      </p>
      <div class="cdef-diagrams">
        <Compass dir={blk.dir} />
        <TapGrid dir={blk.dir} pri={blk.adjustedPri} />
        <ul class="notes">
          <li>
            <span class="swatch">
              <i style={{ background: 'var(--accent)' }} />
            </span>
            Primary, along the direction: strength {blk.adjustedPri}
            {blk.adjustedPri !== blk.pri ? ` (${blk.pri}, scaled by the block’s variance)` : ''}
          </li>
          <li>
            <span class="swatch">
              <i style={{ background: '#e09050' }} />
            </span>
            Secondary, across it: strength {blk.sec}
          </li>
          <li>
            <span class="swatch">
              <i style={{ background: '#b0a0ff' }} />
            </span>
            Both (hover for the weights)
          </li>
        </ul>
      </div>
      <div class="copy-previews plain">
        <Preview image={stagePixels(res, image, frame, stageBefore(res, image, frame, STAGE.CDEF), area)} label="Before" />
        <span class="arrow">→</span>
        <Preview image={stagePixels(res, image, frame, STAGE.CDEF, area)} label="After" />
      </div>
      <p class="muted">
        Each tap pulls the pixel towards its neighbour, but only by a limited amount: big differences are treated as real
        edges and ignored (damping {blk.damping}). That removes ringing around edges without blurring them.
      </p>
    </>
  );
}

// --- Loop restoration

function Restoration({ res, image, frame, rows }: { res: TraceResult; image: number; frame: number; rows: [number, number] }) {
  const pointer = usePointer(res, image);
  const p = pointer.value;
  const at = p ?? { x: 0, y: rows[0] };
  const u = restorationUnitAt(res, image, frame, at.x, at.y);
  if (!u) return <p class="muted">Hover the image to pick a restoration unit.</p>;
  const before = stageBefore(res, image, frame, STAGE.LR);
  const cx = p ? p.x : u.rect[0] + Math.min(u.rect[2], 64) / 2;
  const cy = p ? p.y : u.rect[1] + Math.min(u.rect[3], 64) / 2;
  const area = centred(cx, cy, 32);
  return (
    <>
      <p>
        {p ? 'The unit at the pointer' : 'The first unit in this row'}: {u.rect[2]}×{u.rect[3]} at {u.rect[0]},{' '}
        {u.rect[1]}.{' '}
        {u.type === 0
          ? 'Restoration is off here.'
          : u.type === 1
            ? 'A Wiener filter: 7 taps across, then 7 down, chosen by the encoder to make the result closest to the original.'
            : 'The self-guided filter: box filters that smooth flat areas but not edges, blended with the input by coded weights.'}
      </p>
      {u.type === 1 ? (
        <div class="taps-row">
          <Taps taps={u.horizontal} label="Across" />
          <Taps taps={u.vertical} label="Down" />
        </div>
      ) : null}
      {u.type === 2 ? (
        <ul class="notes">
          {u.radii.map((r, i) =>
            r ? (
              <li key={i}>
                Radius {r} box filter, weight {u.weights[i]}/128
              </li>
            ) : null,
          )}
          <li>The output is the input plus each filter’s difference from it, times its weight.</li>
        </ul>
      ) : null}
      {u.type ? (
        <div class="copy-previews plain">
          <Preview image={stagePixels(res, image, frame, before, area)} label="Before" />
          <span class="arrow">→</span>
          <Preview image={stagePixels(res, image, frame, STAGE.LR, area)} label="After" />
        </div>
      ) : null}
      <p class="muted">
        Unlike the other filters, its parameters are fitted by the encoder per unit, so it can undo blur the earlier steps
        left behind. Coding them costs bits, so units where it doesn’t help turn it off.
      </p>
    </>
  );
}

// --- Film grain

function ScalingCurves({ g }: { g: Int32Array }) {
  const S = 120;
  const series = [
    { n: g[GRAIN.NUM_Y], at: GRAIN.Y_POINTS, cls: 'y', label: 'Y' },
    { n: g[GRAIN.NUM_CB], at: GRAIN.CB_POINTS, cls: 'cb', label: 'Cb' },
    { n: g[GRAIN.NUM_CR], at: GRAIN.CR_POINTS, cls: 'cr', label: 'Cr' },
  ].filter((s) => s.n > 0);
  const X = (v: number) => (v / 255) * S;
  const Y = (v: number) => S - (v / 255) * S;
  return (
    <figure class="scaling">
      <svg viewBox={`0 0 ${S} ${S}`} width={S} height={S}>
        <rect width={S} height={S} />
        {series.map((s) => {
          const pts = Array.from({ length: s.n }, (_, i) => [g[s.at + i * 2], g[s.at + i * 2 + 1]]);
          // Flat beyond the first and last points.
          const all = [[0, pts[0][1]], ...pts, [255, pts[pts.length - 1][1]]];
          return <polyline key={s.label} class={s.cls} points={all.map(([x, y]) => `${X(x)},${Y(y)}`).join(' ')} />;
        })}
      </svg>
      <figcaption>
        Grain strength against brightness ({series.map((s) => s.label).join(', ')})
      </figcaption>
    </figure>
  );
}

/** The grain that was added: output minus the frame before grain, as grey around mid. */
function grainPatch(res: TraceResult, image: number, frame: number, [x0, y0, w, h]: Rect): ImageData | null {
  const stages = res.traces[image].frames[frame].stages;
  const out = stages[STAGE.OUTPUT]?.[0];
  const before = stages[referenceStage(res, image, frame)]?.[0];
  if (!out || !before) return null;
  const bd = res.traces[image].arrays[V.FRAME][frame * W.FRAME + F.BIT_DEPTH] || 8;
  const img = new ImageData(w, h);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const x = Math.max(0, Math.min(out.width - 1, x0 + c));
      const y = Math.max(0, Math.min(out.height - 1, y0 + r));
      const d = (out.data[y * out.width + x] - before.data[y * before.width + x]) >> (bd - 8);
      const v = Math.max(0, Math.min(255, 128 + d * 4));
      img.data.set([v, v, v, 255], (r * w + c) * 4);
    }
  }
  return img;
}

function Grain({ res, image, frame }: { res: TraceResult; image: number; frame: number }) {
  const pointer = usePointer(res, image);
  const trace = res.traces[image];
  const at = trace.arrays[V.FRAME][frame * W.FRAME + F.GRAIN];
  if (at < 0) return null;
  const g = trace.arrays[V.GRAIN].subarray(at * W.GRAIN, (at + 1) * W.GRAIN);
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const p = pointer.value ?? { x: fr[F.WIDTH] / 2, y: fr[F.HEIGHT] / 2 };
  const area = centred(Math.round(p.x), Math.round(p.y), 32);
  return (
    <>
      <p>
        Grain is generated from a random seed ({g[GRAIN.SEED]}), shaped by an autoregressive filter (lag{' '}
        {g[GRAIN.AR_LAG]}) so it has the right texture, and scaled by brightness using the curves below. Coding a few
        parameters is far cheaper than coding real noise.
      </p>
      <div class="grain-row">
        <ScalingCurves g={g} />
        <div class="copy-previews plain">
          <Preview image={stagePixels(res, image, frame, referenceStage(res, image, frame), area)} label="Before" />
          <Preview image={grainPatch(res, image, frame, area)} label="Grain added (×4)" />
          <Preview image={stagePixels(res, image, frame, STAGE.OUTPUT, area)} label="After" />
        </div>
      </div>
      <p class="muted">
        {g[GRAIN.CHROMA_FROM_LUMA] ? 'Chroma grain strength follows luma. ' : ''}
        {g[GRAIN.OVERLAP] ? 'Grain blocks are blended where they overlap, to hide seams. ' : ''}
        Grain is only in the output: the frame other frames predict from stays clean.
        {pointer.value ? '' : ' Hover the image to look elsewhere.'}
      </p>
    </>
  );
}

export function FilterDetail({ res, s }: { res: TraceResult; s: number }) {
  const tl = res.timeline;
  const image = tl.image[s];
  const frame = tl.frame[s];
  const stage = tl.stages[tl.stage[s]];
  const ft = tl.sections[image]?.frames[frame];
  if (!ft) return null;
  const row = tl.ref[s];
  const rows: [number, number] = [row * ft.filterRowHeight, (row + 1) * ft.filterRowHeight];
  switch (stage.kind) {
    case 'deblock-v':
      return <Deblock res={res} image={image} frame={frame} dir={0} rows={rows} />;
    case 'deblock-h':
      return <Deblock res={res} image={image} frame={frame} dir={1} rows={rows} />;
    case 'cdef':
      return <Cdef res={res} image={image} frame={frame} rows={rows} />;
    case 'lr':
      return <Restoration res={res} image={image} frame={frame} rows={rows} />;
    case 'grain':
      return <Grain res={res} image={image} frame={frame} />;
    default:
      return null;
  }
}
