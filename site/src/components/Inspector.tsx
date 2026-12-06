import { useComputed } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import type { Field } from '../container/reader.ts';
import type { Box } from '../container/boxes.ts';
import {
  BLOCK_SIZES,
  cflAlphas,
  FILTER_INTRA_MODES,
  INTERP_FILTERS,
  MODE_ANGLE,
  MOTION_MODES,
  PARTITIONS,
  REF_FRAMES,
  RESTORATION_TYPES,
  TX_SIZES,
  UV_CFL_PRED,
  UV_MODES,
  Y_MODES,
} from '../decode/av1.ts';
import { CATEGORY_LABELS, type Category } from '../decode/names.ts';
import { B, F, T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { COMPOSE_EXPLANATIONS } from '../explanations.ts';
import { formatBits, headerReads, type SymbolRow, symbols } from '../inspect.ts';
import { colourInfo, yuvToRgb } from '../render/colour.ts';
import { framesAt } from '../render/scene.ts';
import { hoverPos, planeView, result, step } from '../state.ts';
import { StepKind, stepBits } from '../timeline.ts';
import { BlockCopy } from './BlockCopy.tsx';
import { GridLayout, TransformDiagram } from './Compose.tsx';
import { FilterDetail } from './FilterDetail.tsx';
import { InterPrediction } from './InterPrediction.tsx';
import { Palette } from './Palette.tsx';
import { Partition } from './Partition.tsx';
import { PredictionSources } from './PredictionSources.tsx';
import { ResidualBuild } from './ResidualBuild.tsx';
import { frameAtPoint } from './Viewer.tsx';

type Row = [string, ComponentChildren];

function Rows({ rows }: { rows: Row[] }) {
  return (
    <dl class="rows">
      {rows.map(([k, v]) => (
        <>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </>
      ))}
    </dl>
  );
}

function fieldValue(f: Field): string {
  if (f.display) return f.display;
  if (Array.isArray(f.value)) return f.value.join(', ');
  return String(f.value);
}

function FieldTable({ fields }: { fields: { name: string; value: string; bits: number; title?: string }[] }) {
  if (!fields.length) return null;
  return (
    <table class="fields">
      <thead>
        <tr>
          <th>Field</th>
          <th>Value</th>
          <th>Bits</th>
        </tr>
      </thead>
      <tbody>
        {fields.map((f, i) => (
          <tr key={i} title={f.title}>
            <td>{f.name}</td>
            <td>{f.value}</td>
            <td class="num">{Number.isInteger(f.bits) ? f.bits : f.bits.toFixed(2)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function BoxView({ box, depth = 0 }: { box: Box; depth?: number }) {
  return (
    <details open={depth === 0} class="box">
      <summary>
        <code>{box.type}</code> {box.end - box.start} bytes at {box.start}
        {box.error ? <span class="warn"> · {box.error}</span> : null}
      </summary>
      <FieldTable fields={box.fields.map((f) => ({ name: f.name, value: fieldValue(f), bits: f.bitLength }))} />
      {box.children.map((c, i) => (
        <BoxView key={i} box={c} depth={depth + 1} />
      ))}
    </details>
  );
}

function modeLabel(b: Int32Array, o: number): string {
  if (b[o + B.INTRABC]) return 'Intra block copy';
  const m = b[o + B.Y_MODE];
  const name = Y_MODES[m] ?? String(m);
  if (b[o + B.IS_INTER]) return name;
  if (b[o + B.FILTER_INTRA] >= 0) return `Filter intra: ${FILTER_INTRA_MODES[b[o + B.FILTER_INTRA]]}`;
  if (MODE_ANGLE[m] !== undefined) {
    const delta = b[o + B.ANGLE_Y];
    return `${name} (${MODE_ANGLE[m] + delta * 3}°${delta ? `, delta ${delta > 0 ? '+' : ''}${delta}` : ''})`;
  }
  return name;
}

function isIntraCoded(res: TraceResult, image: number, block: number) {
  const b = res.traces[image].arrays[V.BLOCK];
  const o = block * W.BLOCK;
  return !b[o + B.IS_INTER] && !b[o + B.INTRABC];
}

export function blockRows(res: TraceResult, image: number, block: number): Row[] {
  const trace = res.traces[image];
  const b = trace.arrays[V.BLOCK];
  const o = block * W.BLOCK;
  const rows: Row[] = [
    ['Block', `${BLOCK_SIZES[b[o + B.BSIZE]]} at ${b[o + B.MI_COL] * 4}, ${b[o + B.MI_ROW] * 4}`],
    ['Partition', PARTITIONS[b[o + B.PARTITION]] ?? '–'],
    // A palette replaces the coded mode (which is DC_PRED).
    ['Prediction', b[o + B.PAL_Y] ? `Palette, ${b[o + B.PAL_Y]} colours` : modeLabel(b, o)],
  ];
  if (!b[o + B.IS_INTER] && !b[o + B.INTRABC] && b[o + B.CHROMA_REF]) {
    let uv = UV_MODES[b[o + B.UV_MODE]] ?? '–';
    if (b[o + B.PAL_UV]) {
      uv = `Palette, ${b[o + B.PAL_UV]} colours`;
    } else if (b[o + B.UV_MODE] === UV_CFL_PRED) {
      const [au, av] = cflAlphas(b[o + B.CFL_SIGNS], b[o + B.CFL_IDX]);
      uv = `Chroma from luma (α U ${au}, V ${av})`;
    } else if (MODE_ANGLE[b[o + B.UV_MODE]] !== undefined && b[o + B.ANGLE_UV]) {
      uv += ` (delta ${b[o + B.ANGLE_UV]})`;
    }
    rows.push(['Chroma prediction', uv]);
  }
  if (b[o + B.IS_INTER] || b[o + B.INTRABC]) {
    const mv = `${b[o + B.MV0_COL] / 8}, ${b[o + B.MV0_ROW] / 8}`;
    rows.push([b[o + B.INTRABC] ? 'Block vector' : 'Motion vector', `${mv} px`]);
  }
  if (b[o + B.IS_INTER]) {
    rows.push(['Reference', [b[o + B.REF0], b[o + B.REF1]].filter((r) => r > 0).map((r) => REF_FRAMES[r]).join(' + ')]);
    rows.push(['Motion mode', MOTION_MODES[b[o + B.MOTION_MODE]] ?? '–']);
    rows.push(['Interpolation', INTERP_FILTERS[b[o + B.INTERP] & 3] ?? '–']);
  }
  rows.push(['Skip residual', b[o + B.SKIP] ? 'yes' : 'no']);
  rows.push(['Transform size', TX_SIZES[b[o + B.TX_SIZE]] ?? '–']);
  rows.push(['qindex', String(b[o + B.QINDEX])]);
  if (b[o + B.SEGMENT]) rows.push(['Segment', String(b[o + B.SEGMENT])]);
  if (b[o + B.CDEF] >= 0) rows.push(['CDEF index', String(b[o + B.CDEF])]);
  if (b[o + B.LOSSLESS]) rows.push(['Lossless', 'yes']);
  return rows;
}

function BitsLine({ res, s }: { res: TraceResult; s: number }) {
  const bits = [...stepBits(res.timeline, s)];
  if (!bits.length) return <p class="muted">No bits read in this step.</p>;
  const total = bits.reduce((n, [, v]) => n + v, 0);
  return (
    <p class="muted">
      {formatBits(total)}:{' '}
      {bits.map(([c, v]) => `${CATEGORY_LABELS[c as Category]} ${formatBits(v)}`).join(', ')}
    </p>
  );
}

function Odds({ row }: { row: SymbolRow }) {
  if (row.literalBits !== undefined) {
    return (
      <span class="odds literal" title={`${row.literalBits} plain bit${row.literalBits === 1 ? '' : 's'}: every value is equally likely`}>
        <i style={{ width: '100%' }} />
      </span>
    );
  }
  const probs = row.probs ?? [];
  const p = probs[row.value] ?? 0;
  const title = `${probs.length} possible values. ${row.value} had a ${(p * 100).toFixed(p < 0.1 ? 1 : 0)}% chance, so about ${(-Math.log2(Math.max(p, 1e-6))).toFixed(2)} bits.`;
  return (
    <span class="odds" title={title}>
      {probs.map((q, k) => (
        <i key={k} class={k === row.value ? 'chosen' : undefined} style={{ width: `${q * 100}%` }} />
      ))}
    </span>
  );
}

function Symbols({ res, image, from, to }: { res: TraceResult; image: number; from: number; to: number }) {
  if (from < 0 || to <= from) return null;
  const list = symbols(res, image, from, to);
  const shown = list.slice(0, 400);
  return (
    <details class="symbols">
      <summary>Symbols ({list.length})</summary>
      <p class="muted">
        Each bar is the decoder’s model of how likely each value is, with the value read highlighted. A symbol costs
        about −log₂ of its probability, so an expected value is almost free and a surprising one costs several bits. The
        model adapts as values are read. Hover a bar for the numbers.
      </p>
      <table class="fields">
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Value</th>
            <th>Odds</th>
            <th>Bits</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r, i) => (
            <tr key={i} title={r.source}>
              <td>{r.name}</td>
              <td>{r.value}</td>
              <td>
                <Odds row={r} />
              </td>
              <td class="num">{Number.isInteger(r.bits) ? r.bits : r.bits.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.length > shown.length ? <p class="muted">…and {list.length - shown.length} more.</p> : null}
    </details>
  );
}

function filterRows(res: TraceResult, image: number, frame: number, stageKind: string): Row[] {
  const f = res.traces[image].arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  switch (stageKind) {
    case 'deblock-v':
    case 'deblock-h':
      return [
        ['Level (Y vertical, horizontal)', `${f[F.LF_LEVEL0]}, ${f[F.LF_LEVEL1]}`],
        ['Level (U, V)', `${f[F.LF_LEVEL_U]}, ${f[F.LF_LEVEL_V]}`],
        ['Sharpness', String(f[F.LF_SHARPNESS])],
      ];
    case 'cdef': {
      const n = 1 << f[F.CDEF_BITS];
      const strengths = Array.from({ length: n }, (_, i) => {
        const y = f[F.CDEF_STRENGTHS + i];
        const uv = f[F.CDEF_UV_STRENGTHS + i];
        return `${i}: Y ${y >> 2}/${y & 3}, UV ${uv >> 2}/${uv & 3}`;
      });
      return [
        ['Damping', String(f[F.CDEF_DAMPING])],
        ['Strengths (primary/secondary)', strengths.join('; ')],
      ];
    }
    case 'lr':
      return [
        ['Type (Y, U, V)', [0, 1, 2].map((p) => RESTORATION_TYPES[f[F.LR_TYPE + p]] ?? '–').join(', ')],
        ['Unit size (Y)', `${f[F.LR_UNIT_SIZE]} px`],
      ];
    case 'superres':
      return [
        ['Coded width', `${f[F.CODED_WIDTH]} px`],
        ['Upscaled width', `${f[F.WIDTH]} px`],
        ['Denominator', `${f[F.SUPERRES_DENOM]}/8`],
      ];
    default:
      return [];
  }
}

function StepDetails({ res, s }: { res: TraceResult; s: number }) {
  const tl = res.timeline;
  const kind = tl.kind[s];
  const image = tl.image[s];
  const ref = tl.ref[s];
  const stage = tl.stages[tl.stage[s]];
  switch (kind) {
    case StepKind.Box: {
      const box = tl.containerBoxes[ref];
      return (
        <>
          <BitsLine res={res} s={s} />
          <BoxView box={box} />
        </>
      );
    }
    case StepKind.ItemData: {
      const item = res.avif.items.get(ref);
      if (!item) return null;
      return (
        <>
          <BitsLine res={res} s={s} />
          <Rows
            rows={[
              ['Item', `${item.id} (${item.type})`],
              ['Name', item.name || '–'],
              ['Size', `${item.data.length} bytes`],
            ]}
          />
          <GridLayout res={res} item={item} />
        </>
      );
    }
    case StepKind.Obu: {
      const section = tl.sections[image];
      const obu = section.obus[ref];
      const reads = headerReads(res, image, obu.payloadStart, obu.end);
      return (
        <>
          <BitsLine res={res} s={s} />
          <Rows rows={[['OBU', `${obu.typeName}, ${obu.end - obu.start} bytes`]]} />
          {res.coded[image]?.cell ? <GridLayout res={res} item={res.coded[image].item} /> : null}
          <FieldTable
            fields={[
              ...obu.fields.map((f) => ({ name: f.name, value: fieldValue(f), bits: f.bitLength })),
              ...reads.map((r) => ({ name: r.name, value: String(r.value), bits: r.bits, title: r.source })),
            ]}
          />
        </>
      );
    }
    case StepKind.Block:
      return (
        <>
          <BitsLine res={res} s={s} />
          <Rows rows={blockRows(res, image, ref)} />
          <Partition res={res} image={image} block={ref} />
          <Palette res={res} image={image} block={ref} />
          {isIntraCoded(res, image, ref) ? (
            <p class="muted">The prediction itself is shown at each transform block’s prediction step, which come next.</p>
          ) : null}
          <BlockCopy res={res} image={image} block={ref} />
          <Symbols res={res} image={image} from={tl.symStart[s]} to={tl.symEnd[s]} />
        </>
      );
    case StepKind.PredInter: {
      const intrabc = res.traces[image].arrays[V.BLOCK][ref * W.BLOCK + B.INTRABC];
      return (
        <>
          {intrabc ? (
            <BlockCopy res={res} image={image} block={ref} />
          ) : (
            <InterPrediction res={res} image={image} block={ref} />
          )}
          <Rows rows={blockRows(res, image, ref)} />
        </>
      );
    }
    case StepKind.PredIntra:
    case StepKind.Residual: {
      const t = res.traces[image].arrays[V.TXB];
      const o = ref * W.TXB;
      const plane = ['Y', 'U', 'V'][t[o + T.PLANE]];
      const isPred = kind === StepKind.PredIntra;
      return (
        <>
          <p>
            {isPred
              ? `Prediction of a ${t[o + T.W]}×${t[o + T.H]} ${plane} transform block.`
              : `Residual of a ${t[o + T.W]}×${t[o + T.H]} ${plane} transform block: the coefficients are inverse-transformed and added to the prediction.`}
            {t[o + T.EOB] === 0 ? ' It has no coefficients, so the prediction is the reconstruction.' : ''}
          </p>
          <BitsLine res={res} s={s} />
          <Symbols res={res} image={image} from={tl.symStart[s]} to={tl.symEnd[s]} />
          {/* The prediction has its own step before the residual, so only show it there. */}
          {isPred ? (
            !t[o + T.IS_INTER] ? <PredictionSources res={res} image={image} txb={ref} /> : <BlockCopy res={res} image={image} block={t[o + T.BLOCK]} />
          ) : null}
          {!isPred && t[o + T.EOB] > 0 ? <ResidualBuild key={`${image}/${ref}`} res={res} image={image} txb={ref} step={s} /> : null}
        </>
      );
    }
    case StepKind.FilterRow:
    case StepKind.Superres:
      return (
        <>
          {kind === StepKind.FilterRow ? <p class="muted">Rows {ref * 64}–{ref * 64 + 63}.</p> : null}
          <Rows rows={filterRows(res, image, tl.frame[s], stage.kind)} />
          <FilterDetail res={res} s={s} />
        </>
      );
    case StepKind.Grain:
      return <FilterDetail res={res} s={s} />;
    case StepKind.Compose: {
      const op = tl.composeOps[ref];
      return (
        <>
          <p>{COMPOSE_EXPLANATIONS[op]}</p>
          {op === 'yuv-rgb' ? <YuvMatrix res={res} /> : null}
          {op === 'clap' || op === 'irot' || op === 'imir' ? <TransformDiagram res={res} op={op} /> : null}
        </>
      );
    }
  }
  return null;
}

function YuvMatrix({ res }: { res: TraceResult }) {
  const m = yuvToRgb(colourInfo(res));
  if (m.identity) return <p class="muted">Identity matrix: the planes are G, B and R.</p>;
  if (m.ycgco) return <p class="muted">YCgCo.</p>;
  return (
    <table class="matrix">
      <tbody>
        {m.rows.map((r, i) => (
          <tr key={i}>
            <th>{'RGB'[i]} =</th>
            {r.map((v, j) => (
              <td key={j}>
                {v.toFixed(4)} × {['Y', '(U − ½)', '(V − ½)'][j]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Hovered({ res }: { res: TraceResult }) {
  const info = useComputed(() => {
    const h = hoverPos.value;
    if (!h) return null;
    const draws = framesAt(res, Math.min(step.value, res.timeline.count - 1), planeView.value);
    const hit = frameAtPoint(res, draws, h.x, h.y);
    if (!hit) return null;
    return { image: hit.draw.image, block: hit.block, x: Math.floor(hit.x), y: Math.floor(hit.y) };
  });
  const v = info.value;
  if (!v) return <p class="muted">Hover over the image to see the block under the pointer. Click a block to jump to it.</p>;
  return (
    <>
      <h2>
        Under the pointer ({v.x}, {v.y})
      </h2>
      {v.block >= 0 ? <Rows rows={blockRows(res, v.image, v.block)} /> : <p class="muted">No block here.</p>}
    </>
  );
}

export function Inspector() {
  const res = result.value;
  if (!res) return null;
  return <InspectorInner res={res} />;
}

function InspectorInner({ res }: { res: TraceResult }) {
  const s = useComputed(() => Math.min(step.value, res.timeline.count - 1));
  return (
    <div class="inspector">
      <section>
        <h2>This step</h2>
        <StepDetails res={res} s={s.value} />
      </section>
      <section>
        <Hovered res={res} />
      </section>
    </div>
  );
}

