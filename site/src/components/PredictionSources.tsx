import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { FILTER_INTRA_MODES, MODE_ANGLE, Y_MODES } from '../decode/av1.ts';
import { F, T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { predictionFor } from '../predict/at-step.ts';
import { capturedPrediction, type IntraPrediction } from '../predict/intra.ts';
import { FilterIntra } from './FilterIntra.tsx';
import { Palette } from './Palette.tsx';
import { Preview } from './Preview.tsx';

const SIZE = 340;
const LANE = 26;
const PAETH_COLOURS = ['rgba(0, 220, 255, 0.45)', 'rgba(255, 220, 0, 0.45)', 'rgba(255, 60, 200, 0.45)'];
const PAETH_NAMES = ['left', 'above', 'above-left'];

function describe(p: IntraPrediction): string {
  if (p.kind === 3)
    return 'Palette: the block’s colours are coded in the bitstream, and each pixel is an index into them, so no neighbours are used. It suits areas with few distinct colours, like text and graphics.';
  const base = p.filterMode !== 5 ? `Filter intra (${FILTER_INTRA_MODES[p.filterMode]})` : (Y_MODES[p.mode] ?? `mode ${p.mode}`);
  if (p.kind === 2 && p.filterMode === 5) {
    const delta = (p.angle - MODE_ANGLE[p.mode]) / 3;
    return `${base} at ${p.angle}°${delta ? ` (delta ${delta > 0 ? '+' : ''}${delta})` : ''}`;
  }
  if (p.cfl) return `Chroma from luma: DC, plus α = ${p.cfl.alphaQ3}/8 × the luma’s detail`;
  return base;
}

function sourceLabel(p: IntraPrediction, i: number): string {
  const s = p.sources[i];
  if (s.kind === 'fixed') return 'fixed value';
  if (s.kind === 'corner') return 'above-left';
  if (s.kind === 'above') {
    const k = s.x - p.x;
    return k < p.w ? `above ${k}` : `above-right ${k - p.w}`;
  }
  const k = s.y - p.y;
  return k < p.h ? `left ${k}` : `below-left ${k - p.h}`;
}

export function PredictionSources({ res, image, txb }: { res: TraceResult; image: number; txb: number }) {
  const { p, shares } = predictionFor(res, image, txb);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [pinnedPixel, setPinnedPixel] = useState<number | null>(null);
  useEffect(() => {
    setHover(null);
    setPinnedPixel(null);
  }, [image, txb]);
  const pixel = hover ?? pinnedPixel;

  const geo = useMemo(() => {
    if (!p) return null;
    let nAbove = 0;
    let nLeft = 0;
    for (const s of p.sources) {
      if (s.kind === 'above') nAbove = Math.max(nAbove, s.x - p.x + 1);
      if (s.kind === 'left') nLeft = Math.max(nLeft, s.y - p.y + 1);
    }
    const cols = 1 + Math.max(p.w, nAbove);
    const rows = 1 + Math.max(p.h, nLeft);
    const scale = Math.max(2, Math.min(24, Math.floor((SIZE - LANE) / Math.max(cols, rows))));
    return { scale, ox: LANE + scale, oy: LANE + scale, width: LANE + cols * scale, height: LANE + rows * scale };
  }, [p]);

  const matches = useMemo(() => {
    if (!p || p.kind === 3) return null;
    const actual = capturedPrediction(res, p);
    return actual ? p.predicted.every((v, i) => actual[i] < 0 || actual[i] === v) : null;
  }, [p]);

  const maxValue = useMemo(() => {
    const fr = res.traces[image].arrays[V.FRAME];
    return (1 << (fr[F.BIT_DEPTH] || 8)) - 1;
  }, [res, image]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !p || !geo) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = geo.width * dpr;
    canvas.height = geo.height * dpr;
    canvas.style.width = `${geo.width}px`;
    canvas.style.height = `${geo.height}px`;
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, geo.width, geo.height);
    const { scale: s, ox, oy } = geo;
    const grey = (v: number) => {
      const g = Math.round((v / maxValue) * 255);
      return `rgb(${g},${g},${g})`;
    };
    const cell = (cx: number, cy: number) => [ox + cx * s, oy + cy * s] as const;

    // The predicted block.
    for (let r = 0; r < p.h; r++) {
      for (let c = 0; c < p.w; c++) {
        const [x, y] = cell(c, r);
        ctx.fillStyle = grey(p.predicted[r * p.w + c]);
        ctx.fillRect(x, y, s, s);
        if (p.paeth) {
          ctx.fillStyle = PAETH_COLOURS[p.paeth[r * p.w + c]];
          ctx.fillRect(x, y, s, s);
        }
      }
    }
    ctx.strokeStyle = 'rgba(255,255,0,0.9)';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox - 0.5, oy - 0.5, p.w * s + 1, p.h * s + 1);

    // Source pixels, and how much of the block each accounts for.
    let max = 0;
    if (shares) for (let i = 1; i < shares.length; i++) max = Math.max(max, Math.abs(shares[i]));
    p.sources.forEach((src, i) => {
      if (src.kind === 'fixed') return;
      const [x, y] = cell(src.x - p.x, src.y - p.y);
      const used = shares ? Math.abs(shares[i]) > 1e-6 : false;
      ctx.globalAlpha = used || !shares ? 1 : 0.25;
      ctx.fillStyle = grey(p.sourceValues[i]);
      ctx.fillRect(x, y, s, s);
      ctx.globalAlpha = 1;
      if (!shares || !max || !used) return;
      const len = (Math.abs(shares[i]) / max) * (LANE - 4);
      ctx.fillStyle = shares[i] > 0 ? 'rgb(0,220,255)' : 'rgb(255,140,0)';
      if (src.kind === 'left') ctx.fillRect(x - 2 - len, y + 0.5, len, Math.max(1, s - 1));
      else if (src.kind === 'above') ctx.fillRect(x + 0.5, y - 2 - len, Math.max(1, s - 1), len);
      else ctx.fillRect(x - 2 - len * 0.7, y - 2 - len * 0.7, len * 0.7, len * 0.7);
    });
    if (s >= 6) {
      ctx.strokeStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath();
      for (let c = 0; c <= p.w; c++) {
        ctx.moveTo(ox + c * s, oy);
        ctx.lineTo(ox + c * s, oy + p.h * s);
      }
      for (let r = 0; r <= p.h; r++) {
        ctx.moveTo(ox, oy + r * s);
        ctx.lineTo(ox + p.w * s, oy + r * s);
      }
      ctx.stroke();
    }

    // Where the chosen pixel came from.
    if (pixel !== null && p.weights) {
      const n = p.sources.length;
      const pc = pixel % p.w;
      const pr = Math.floor(pixel / p.w);
      const [cx, cy] = cell(pc + 0.5, pr + 0.5);
      for (let i = 1; i < n; i++) {
        const wgt = p.weights[pixel * n + i];
        if (Math.abs(wgt) < 0.005) continue;
        const src = p.sources[i] as { x: number; y: number };
        const [sx, sy] = cell(src.x - p.x + 0.5, src.y - p.y + 0.5);
        ctx.strokeStyle = wgt > 0 ? `rgba(0,220,255,${0.35 + 0.65 * Math.min(1, Math.abs(wgt))})` : 'rgba(255,140,0,0.9)';
        ctx.lineWidth = Math.max(0.75, Math.min(6, Math.abs(wgt) * 8));
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(sx, sy);
        ctx.stroke();
      }
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(ox + pc * s, oy + pr * s, s, s);
    }
  }, [p, geo, pixel, shares, maxValue]);

  if (!p) return null;
  if (p.kind === 3) {
    return (
      <>
        <h3>Where the prediction comes from</h3>
        <p>{describe(p)}</p>
        <Palette res={res} image={image} block={res.traces[image].arrays[V.TXB][txb * W.TXB + T.BLOCK]} plane={p.plane} />
      </>
    );
  }

  const pixelAt = (e: MouseEvent) => {
    if (!geo) return null;
    const r = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
    const c = Math.floor((e.clientX - r.left - geo.ox) / geo.scale);
    const row = Math.floor((e.clientY - r.top - geo.oy) / geo.scale);
    return c >= 0 && row >= 0 && c < p.w && row < p.h ? row * p.w + c : null;
  };

  const n = p.sources.length;
  const fixedShare = shares ? shares[0] : 0;
  let breakdown: { label: string; weight: number; value: number }[] = [];
  if (pixel !== null && p.weights) {
    for (let i = 0; i < n; i++) {
      const wgt = p.weights[pixel * n + i];
      if (Math.abs(wgt) >= 0.005) breakdown.push({ label: sourceLabel(p, i), weight: wgt, value: p.sourceValues[i] });
    }
    breakdown = breakdown.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)).slice(0, 8);
  }

  return (
    <div class="pred-sources">
      <h3>Where the prediction comes from</h3>
      <p>
        {describe(p)}
      </p>
      {matches === false ? (
        <p class="warn">
          This doesn’t match the decoder’s own prediction, so the sources and weights below may be wrong. Please report
          the file.
        </p>
      ) : null}
      <canvas
        ref={canvasRef}
        onMouseMove={(e) => setHover(pixelAt(e))}
        onMouseLeave={() => setHover(null)}
        onClick={(e) => setPinnedPixel(pixelAt(e))}
      />
      <p class="muted">
        Bars show each neighbour’s share of the whole block
        {fixedShare > 0.0005 ? `; ${(fixedShare * 100).toFixed(1)}% comes from fixed values, where there are no neighbours` : ''}.
        {p.paeth ? ' Paeth picks one neighbour per pixel: ' : ' Hover over a pixel to see its sources.'}
        {p.paeth
          ? PAETH_NAMES.map((name, i) => (
              <span key={name} class="swatch">
                <i style={{ background: PAETH_COLOURS[i] }} />
                {name}
              </span>
            ))
          : null}
      </p>
      {p.notes.length ? (
        <ul class="notes">
          {p.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
      {p.filterMode !== 5 ? <FilterIntra p={p} pixel={pixel} /> : null}
      {p.cfl ? <CflBuild p={p} max={maxValue} /> : null}
      {pixel !== null ? (
        <table class="fields">
          <thead>
            <tr>
              <th>Pixel {pixel % p.w}, {Math.floor(pixel / p.w)} = {p.predicted[pixel]}</th>
              <th>Value</th>
              <th>Weight</th>
            </tr>
          </thead>
          <tbody>
            {breakdown.map((b) => (
              <tr key={b.label}>
                <td>{b.label}</td>
                <td class="num">{b.value}</td>
                <td class="num">{(b.weight * 100).toFixed(1)}%</td>
              </tr>
            ))}
            {p.cfl ? (
              <tr>
                <td>luma detail × α</td>
                <td class="num" />
                <td class="num">{p.cfl.term[pixel] >= 0 ? '+' : ''}{p.cfl.term[pixel]}</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

/** Values from 0 to max as a grey image. */
function greyImage(w: number, h: number, values: ArrayLike<number>, max: number) {
  const img = new ImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const g = Math.max(0, Math.min(255, Math.round((values[i] / max) * 255)));
    img.data.set([g, g, g, 255], i * 4);
  }
  return img;
}

/** Chroma from luma: a flat DC prediction, plus α × the luma's detail. */
function CflBuild({ p, max }: { p: IntraPrediction; max: number }) {
  const cfl = p.cfl!;
  const images = useMemo(
    () => ({
      dc: greyImage(p.w, p.h, cfl.dc, max),
      luma: greyImage(p.w, p.h, Array.from(cfl.lumaQ3, (v) => v / 8), max),
      out: greyImage(p.w, p.h, p.predicted, max),
    }),
    [p, max],
  );
  const alpha = cfl.alphaQ3 / 8;
  return (
    <>
      <div class="copy-previews plain">
        <Preview image={images.dc} label={`DC (${cfl.dc[0]})`} size={84} />
        <span class="arrow">+</span>
        <Preview image={images.luma} label={`Luma × ${alpha}`} size={84} />
        <span class="arrow">=</span>
        <Preview image={images.out} label="Prediction" size={84} />
      </div>
      <p class="muted">
        The luma is the block’s reconstructed luma, averaged down to the chroma size. Its own average is subtracted,
        so only its detail is added: where the luma is brighter than average, this chroma goes{' '}
        {alpha >= 0 ? 'up' : 'down'} by {Math.abs(alpha)} for each level of luma.
      </p>
    </>
  );
}
