import { useEffect, useRef } from 'preact/hooks';

const PANEL = 104;

/** A small image, scaled up to about `size` pixels without smoothing. */
export function Preview({ image, label, size = PANEL }: { image: ImageData | null; label: string; size?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !image) return;
    const scale = Math.max(1, Math.floor(size / Math.max(image.width, image.height)));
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
  }, [image, size]);
  return (
    <figure>
      <canvas ref={ref} />
      <figcaption>{label}</figcaption>
    </figure>
  );
}


/**
 * A filter's taps as bars around a zero line, out of `scale`: how much each
 * neighbouring pixel contributes. Negative taps (orange) sharpen.
 */
export function Taps({ taps, label, scale = 128, centre }: { taps: readonly number[]; label: string; scale?: number; centre?: number }) {
  const H = 40;
  const step = 12;
  const mid = centre ?? Math.floor((taps.length - 1) / 2);
  const zero = H * 0.75;
  return (
    <figure class="taps">
      <svg viewBox={`0 0 ${taps.length * step} ${H}`} width={taps.length * step} height={H}>
        <line x1="0" x2={taps.length * step} y1={zero} y2={zero} />
        {taps.map((t, i) => {
          const len = (t / scale) * H * 0.7;
          return (
            <rect
              key={i}
              class={t < 0 ? 'neg' : undefined}
              x={i * step + 2}
              width={step - 4}
              y={len >= 0 ? zero - len : zero}
              height={Math.max(0.5, Math.abs(len))}
            >
              <title>{`${i - mid > 0 ? '+' : ''}${i - mid} px: ${t}/${scale}`}</title>
            </rect>
          );
        })}
      </svg>
      <figcaption>{label}</figcaption>
    </figure>
  );
}
