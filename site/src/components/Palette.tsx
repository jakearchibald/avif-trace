import { B, F, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { colourInfo, pixelRgb, yuvToRgb } from '../render/colour.ts';

const css = (rgb: number[]) => `rgb(${rgb.map((c) => Math.round(c * 255)).join(' ')})`;

/**
 * A block's palettes. Luma and chroma have separate palettes and separate
 * colour maps, so luma entries are shown as greys and chroma entries at
 * mid-grey luma.
 */
export function Palette({ res, image, block, plane }: { res: TraceResult; image: number; block: number; plane?: number }) {
  const trace = res.traces[image];
  const b = trace.arrays[V.BLOCK];
  const o = block * W.BLOCK;
  const nY = b[o + B.PAL_Y];
  const nUV = b[o + B.PAL_UV];
  if (!nY && !nUV) return null;
  const c = trace.arrays[V.PAL].subarray(b[o + B.PAL_OFFSET], b[o + B.PAL_OFFSET] + nY + 2 * nUV);
  const bitDepth = trace.arrays[V.FRAME][b[o + B.FRAME] * W.FRAME + F.BIT_DEPTH] || 8;
  const max = (1 << bitDepth) - 1;
  const m = yuvToRgb({ ...colourInfo(res), bitDepth });
  const mono = trace.arrays[V.FRAME][b[o + B.FRAME] * W.FRAME + F.MONO] === 1;
  const y = Array.from(c.subarray(0, nY));
  const uv = Array.from({ length: nUV }, (_, i) => [c[nY + i], c[nY + nUV + i]]);
  return (
    <div class="palette">
      {nY && plane !== 1 && plane !== 2 ? (
        <div>
          <span class="muted">Y</span>
          {y.map((v, i) => (
            <span key={i} class="entry" title={`Index ${i}: ${v}`}>
              <i style={{ background: css(pixelRgb(m, v / max, null, null)) }} />
              {v}
            </span>
          ))}
        </div>
      ) : null}
      {nUV && plane !== 0 && !mono ? (
        <div>
          <span class="muted">UV</span>
          {uv.map(([u, v], i) => (
            <span key={i} class="entry" title={`Index ${i}: U ${u}, V ${v}`}>
              <i style={{ background: css(pixelRgb(m, 0.5, u / max, v / max)) }} />
              {u}, {v}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
