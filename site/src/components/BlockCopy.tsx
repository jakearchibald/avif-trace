import { useEffect, useMemo, useRef } from 'preact/hooks';
import { BLOCK_SIZES } from '../decode/av1.ts';
import { B, STAGE, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { blockCopy, copyMatches, stagePixels } from '../predict/intrabc.ts';
import { setStep } from '../state.ts';

const PANEL = 104;

function Preview({ image, label }: { image: ImageData | null; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !image) return;
    const scale = Math.max(1, Math.floor(PANEL / Math.max(image.width, image.height)));
    const dpr = window.devicePixelRatio || 1;
    c.width = image.width * scale * dpr;
    c.height = image.height * scale * dpr;
    c.style.width = `${image.width * scale}px`;
    c.style.height = `${image.height * scale}px`;
    const tmp = new OffscreenCanvas(image.width, image.height);
    tmp.getContext('2d')!.putImageData(image, 0, 0);
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, c.width, c.height);
  }, [image]);
  return (
    <figure>
      <canvas ref={ref} />
      <figcaption>{label}</figcaption>
    </figure>
  );
}

function direction(dx: number, dy: number): string {
  const parts: string[] = [];
  if (dx) parts.push(`${Math.abs(dx)} px ${dx < 0 ? 'left' : 'right'}`);
  if (dy) parts.push(`${Math.abs(dy)} px ${dy < 0 ? 'up' : 'down'}`);
  return parts.join(' and ') || 'in place';
}

export function BlockCopy({ res, image, block }: { res: TraceResult; image: number; block: number }) {
  const copy = useMemo(() => blockCopy(res, image, block), [res, image, block]);
  const pixels = useMemo(() => {
    if (!copy) return null;
    return {
      source: stagePixels(res, image, copy.frame, STAGE.RECON, copy.src),
      copied: stagePixels(res, image, copy.frame, STAGE.PRED, copy.dst),
      final: stagePixels(res, image, copy.frame, STAGE.RECON, copy.dst),
    };
  }, [copy]);
  const matches = useMemo(() => (copy ? copyMatches(res, copy) : null), [copy]);
  if (!copy || !pixels) return null;
  const b = res.traces[image].arrays[V.BLOCK];
  const hasResidual = !b[block * W.BLOCK + B.SKIP];
  return (
    <div class="block-copy">
      <h3>Intra block copy</h3>
      <p>
        This block is a copy of an area decoded earlier in the same frame, {direction(copy.dx, copy.dy)} (block vector{' '}
        {copy.dx}, {copy.dy}). It’s outlined in pink in the image.
      </p>
      {matches === false ? (
        <p class="warn">
          The decoder’s copy doesn’t match the pixels at this source, so the source shown may be wrong. Please report the
          file.
        </p>
      ) : null}
      <div class="copy-previews">
        <Preview image={pixels.source} label={`Source at ${copy.src[0]}, ${copy.src[1]}`} />
        <span class="arrow">→</span>
        <Preview image={pixels.copied} label="Copy (prediction)" />
        <span class="arrow">{hasResidual ? '+ residual →' : '='}</span>
        <Preview image={pixels.final} label="Final" />
      </div>
      {copy.sources.length ? (
        <>
          <p class="muted">The source covers {copy.sources.length === 1 ? 'this block' : 'these blocks'}:</p>
          <ul class="copy-sources">
            {copy.sources.slice(0, 6).map((s) => {
              const o = s.block * W.BLOCK;
              return (
                <li key={s.block}>
                  <button
                    type="button"
                    class="link"
                    onClick={() => setStep(s.step)}
                    disabled={s.step < 0}
                  >
                    {BLOCK_SIZES[b[o + B.BSIZE]]} at {b[o + B.MI_COL] * 4}, {b[o + B.MI_ROW] * 4}
                  </button>{' '}
                  <span class="muted">({Math.round(s.overlap * 100)}% of the source)</span>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      <p class="muted">
        The source must be fully decoded, in the same tile, and far enough behind the current block that a hardware
        decoder can run ahead. Loop filters are off in frames that allow this, so the copy is of unfiltered pixels.
      </p>
    </div>
  );
}
