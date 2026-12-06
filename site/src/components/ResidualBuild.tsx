import { useComputed, useSignal, useSignalEffect } from '@preact/signals';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { TX_TYPES } from '../decode/av1.ts';
import { F, STAGE, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { addPattern, basis1D, type Coef, Kind1D, partialResidual, type Residual, residualOf, scanOrder, stageBlock } from '../predict/residual.ts';
import { patch } from '../state.ts';

const PREVIEW = 104;
const GRID = 340;

const KIND_NOTES: Record<Kind1D, string> = {
  [Kind1D.DCT]: 'cosine waves, even at both ends. The general-purpose choice.',
  [Kind1D.ADST]:
    'sine waves that start near zero at the top or left and grow. Intra prediction is best next to the pixels it predicts from, so its error tends to grow away from them, which this fits.',
  [Kind1D.FLIPADST]: 'the ADST mirrored, for error that grows towards the top or left.',
  [Kind1D.IDTX]: 'no transform: each coefficient is a row or column of pixels as-is. It suits sharp edges, like text.',
  [Kind1D.WHT]: 'used for lossless blocks, as it can be inverted exactly with integers.',
};

/** Draws `values` (w × h) to a canvas, scaled up without smoothing. */
function paint(c: HTMLCanvasElement, w: number, h: number, colour: (i: number) => [number, number, number]) {
  const scale = PREVIEW / Math.max(w, h);
  c.width = w;
  c.height = h;
  c.style.width = `${w * scale}px`;
  c.style.height = `${h * scale}px`;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const [r, g, b] = colour(i);
    img.data.set([r, g, b, 255], i * 4);
  }
  ctx.putImageData(img, 0, 0);
}

/** Signed values as grey around a mid point: lighter is positive. */
const signed = (v: number, scale: number): [number, number, number] => {
  const g = Math.round(Math.max(0, Math.min(255, 128 + (v / scale) * 127)));
  return [g, g, g];
};

/** The lowest few frequencies of a 1D transform, one small plot each, stepped (one step per pixel). */
function BasisPlot({ kind, n }: { kind: Kind1D; n: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const shown = Math.min(4, n);
  useEffect(() => {
    const c = ref.current!;
    const each = 34;
    const gap = 4;
    const width = shown * each + (shown - 1) * gap;
    const height = 26;
    const dpr = window.devicePixelRatio || 1;
    c.width = width * dpr;
    c.height = height * dpr;
    c.style.width = `${width}px`;
    c.style.height = `${height}px`;
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    const m = basis1D(kind, n);
    const peak = Math.max(...m.map(Math.abs));
    for (let k = 0; k < shown; k++) {
      const x0 = k * (each + gap);
      ctx.fillStyle = '#16181d';
      ctx.fillRect(x0, 0, each, height);
      ctx.strokeStyle = '#2e323c';
      ctx.beginPath();
      ctx.moveTo(x0, height / 2);
      ctx.lineTo(x0 + each, height / 2);
      ctx.stroke();
      ctx.strokeStyle = '#5ea2ff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const y = height / 2 - (m[i * n + k] / peak) * (height / 2 - 2);
        ctx.lineTo(x0 + (i / n) * each, y);
        ctx.lineTo(x0 + ((i + 1) / n) * each, y);
      }
      ctx.stroke();
    }
  }, [kind, n]);
  return <canvas ref={ref} title={`The lowest ${shown} frequencies`} />;
}

function TransformKinds({ r }: { r: Residual }) {
  const dirs: [string, Kind1D, number][] = [
    ['Vertical', r.colKind, r.h],
    ['Horizontal', r.rowKind, r.w],
  ];
  const same = r.colKind === r.rowKind;
  return (
    <div class="tx-kinds">
      {dirs.map(([label, kind, n]) => (
        <div key={label}>
          <div>
            {label}: <strong>{kind}</strong>
          </div>
          {kind === Kind1D.IDTX ? null : <BasisPlot kind={kind} n={n} />}
        </div>
      ))}
      <ul class="notes">
        {(same ? [r.colKind] : [r.colKind, r.rowKind]).map((k) => (
          <li key={k}>
            {k}: {KIND_NOTES[k]}
          </li>
        ))}
      </ul>
    </div>
  );
}

function quantNote(r: Residual, c: Coef) {
  // libaom shifts the magnitude, so it rounds towards zero.
  const shift = r.shift ? `, ÷ ${1 << r.shift} rounded towards zero` : '';
  return `level ${c.level} × step ${c.step}${shift} = ${c.value}`;
}

export function ResidualBuild({ res, image, txb, step }: { res: TraceResult; image: number; txb: number; step: number }) {
  const r = useMemo(() => residualOf(res, image, txb), [res, image, txb]);
  const total = r?.coefs.length ?? 0;
  const count = useSignal(total);
  const hover = useSignal<number | null>(null);
  const playing = useSignal(false);
  const patternRef = useRef<HTMLCanvasElement>(null);
  const partialRef = useRef<HTMLCanvasElement>(null);
  const sumRef = useRef<HTMLCanvasElement>(null);
  const gridRef = useRef<HTMLCanvasElement>(null);

  const frame = r?.frame ?? 0;
  const bitDepth = res.traces[image].arrays[V.FRAME][frame * W.FRAME + F.BIT_DEPTH] || 8;
  const max = (1 << bitDepth) - 1;
  const pred = useMemo(() => (r ? stageBlock(res, r, STAGE.PRED) : null), [r]);
  const full = useMemo(() => (r ? partialResidual(r) : null), [r]);
  const scale = useMemo(() => Math.max(1, ...(full ?? []).map(Math.abs)), [full]);
  const scan = useMemo(() => (r ? scanOrder(r.codedW, r.codedH, r.txType) : []), [r]);
  const steps = useMemo(() => new Set(r?.coefs.filter((c) => c.u || c.v).map((c) => c.step)), [r]);

  // The coefficient shown: the hovered one, else the last one added.
  const shown = useComputed(() => hover.value ?? (count.value ? count.value - 1 : null));

  useSignalEffect(() => {
    if (!r || !pred) return;
    const n = count.value;
    const partial = partialResidual(r, n);
    paint(partialRef.current!, r.w, r.h, (i) => signed(partial[i], scale));
    const sum = new Uint16Array(r.w * r.h);
    paint(sumRef.current!, r.w, r.h, (i) => {
      const v = Math.max(0, Math.min(max, Math.round(pred[i] + partial[i])));
      sum[i] = v;
      const g = Math.round((v / max) * 255);
      return [g, g, g];
    });
    // Show the same build-up in the image, except when it's complete, where
    // the decoder's exact reconstruction is already there.
    patch.value =
      n < total ? { step, image, frame: r.frame, plane: r.plane, x: r.x, y: r.y, w: r.w, h: r.h, data: sum } : null;
  });
  useEffect(() => () => void (patch.value = null), []);

  useSignalEffect(() => {
    const k = shown.value;
    if (!r || k === null) return;
    const out = new Float64Array(r.w * r.h);
    addPattern(r, r.coefs[k], out);
    const peak = Math.max(1e-9, ...out.map(Math.abs));
    paint(patternRef.current!, r.w, r.h, (i) => signed(out[i], peak));
  });

  // The coefficient grid: coloured by value, dimmed until added.
  useSignalEffect(() => {
    if (!r) return;
    const c = gridRef.current!;
    const cell = Math.max(4, Math.min(22, Math.floor(GRID / Math.max(r.codedW, r.codedH))));
    const dpr = window.devicePixelRatio || 1;
    c.width = r.codedW * cell * dpr;
    c.height = r.codedH * cell * dpr;
    c.style.width = `${r.codedW * cell}px`;
    c.style.height = `${r.codedH * cell}px`;
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#16181d';
    ctx.fillRect(0, 0, r.codedW * cell, r.codedH * cell);
    const peak = Math.max(...r.coefs.map((k) => Math.abs(k.value)));
    const n = count.value;
    const current = shown.value;
    ctx.font = `${Math.min(10, cell * 0.5)}px ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    r.coefs.forEach((k, i) => {
      const t = Math.sqrt(Math.abs(k.value) / peak);
      const a = (0.2 + 0.8 * t) * (i < n ? 1 : 0.25);
      ctx.fillStyle = k.value > 0 ? `rgba(255,140,60,${a})` : `rgba(60,160,255,${a})`;
      ctx.fillRect(k.u * cell + 0.5, k.v * cell + 0.5, cell - 1, cell - 1);
      const label = String(k.value);
      if (cell >= 14 && ctx.measureText(label).width < cell - 2) {
        ctx.fillStyle = i < n ? '#fff' : '#9097a3';
        ctx.fillText(label, (k.u + 0.5) * cell, (k.v + 0.5) * cell);
      }
    });
    // The scan path up to the end of block: bright as far as coefficients
    // have been added, faint after.
    const reached = n ? r.coefs[n - 1].scan : -1;
    const centre = (p: number) => [(Math.floor(p / r.codedH) + 0.5) * cell, ((p % r.codedH) + 0.5) * cell];
    for (let i = 1; i < r.eob; i++) {
      const [x0, y0] = centre(scan[i - 1]);
      const [x1, y1] = centre(scan[i]);
      ctx.strokeStyle = i <= reached ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    if (current !== null) {
      const k = r.coefs[current];
      ctx.strokeStyle = '#ffff00';
      ctx.lineWidth = 2;
      ctx.strokeRect(k.u * cell + 1, k.v * cell + 1, cell - 2, cell - 2);
    }
  });

  useSignalEffect(() => {
    if (!playing.value) return;
    if (count.peek() >= total) count.value = 0;
    // About three seconds for the whole block, however many coefficients.
    const delay = Math.max(16, Math.min(400, 3000 / total));
    const id = setInterval(() => {
      if (count.peek() >= total) {
        playing.value = false;
        return;
      }
      count.value = count.peek() + 1;
    }, delay);
    return () => clearInterval(id);
  });

  const countLabel = useComputed(() => `${count.value} of ${total}`);
  const countValue = useComputed(() => String(count.value));
  const playLabel = useComputed(() => (playing.value ? 'Pause' : 'Play'));
  const detail = useComputed(() => {
    const k = shown.value;
    if (!r || k === null) return 'No coefficients added yet: the block is just the prediction.';
    const c = r.coefs[k];
    const what = !c.u && !c.v ? 'the DC (average)' : `frequency ${c.u} across, ${c.v} down`;
    return `#${k + 1} in coding order, ${what}: ${quantNote(r, c)}.`;
  });

  if (!r || !total) return null;

  const pick = (e: MouseEvent) => {
    const c = gridRef.current!;
    const rect = c.getBoundingClientRect();
    const cell = rect.width / r.codedW;
    const u = Math.floor((e.clientX - rect.left) / cell);
    const v = Math.floor((e.clientY - rect.top) / cell);
    const i = r.coefs.findIndex((k) => k.u === u && k.v === v);
    return i >= 0 ? i : null;
  };

  return (
    <div class="residual-build">
      <h3>Building the residual</h3>
      <p>
        Each coefficient scales a pattern, and the patterns add up to the residual. They’re coded roughly lowest frequency
        first, so the first few give the broad shape and the rest add detail.
      </p>
      <div class="residual-previews">
        <figure>
          <canvas ref={patternRef} />
          <figcaption>This pattern (scaled)</figcaption>
        </figure>
        <figure>
          <canvas ref={partialRef} />
          <figcaption>Residual so far</figcaption>
        </figure>
        <figure>
          <canvas ref={sumRef} />
          <figcaption>Prediction + residual</figcaption>
        </figure>
      </div>
      <div class="residual-slider">
        <button type="button" class="play" onClick={() => (playing.value = !playing.value)}>
          {playLabel}
        </button>
        <input
          type="range"
          min={0}
          max={total}
          value={countValue}
          onInput={(e) => {
            playing.value = false;
            count.value = Number((e.target as HTMLInputElement).value);
          }}
        />
        <span class="step-label">{countLabel}</span>
      </div>
      <p class="muted">{detail}</p>
      <canvas
        ref={gridRef}
        class="coef-grid"
        onMouseMove={(e) => (hover.value = pick(e))}
        onMouseLeave={() => (hover.value = null)}
        onClick={(e) => {
          const i = pick(e);
          if (i === null) return;
          playing.value = false;
          count.value = i + 1;
        }}
      />
      <p class="muted">
        {TX_TYPES[r.txType]}. Top-left is the lowest frequency; orange is positive, blue negative. The line is the scan
        order, which the {r.eob} coded positions follow; the end of block is coded first, so trailing zeros are free.
        {r.w > 32 || r.h > 32 ? ' Only the lowest 32 frequencies are coded in each direction of a 64-pixel transform.' : ''}{' '}
        Click a coefficient to build up to it.
      </p>
      <p>
        The encoder divided each value by its step and rounded to a whole <em>level</em>, which is the only lossy part. Bigger
        steps mean smaller levels, so fewer bits, but less accuracy.
        {steps.size > 1 ? ' This block’s steps vary with frequency: a quantisation matrix makes fine detail coarser.' : ''}
      </p>
      <TransformKinds r={r} />
    </div>
  );
}
