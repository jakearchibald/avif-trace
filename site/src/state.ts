/** App state, as signals. */
import { unavailable, viewAvailable } from './available.ts';
import { computed, effect, signal } from '@preact/signals';
import type { TraceResponse, TraceResult } from './decode/trace-protocol.ts';
import { StepKind } from './timeline.ts';

export interface LoadedFile {
  name: string;
  bytes: Uint8Array;
}

export const file = signal<LoadedFile | null>(null);
export const status = signal<string | null>(null);
export const error = signal<string | null>(null);
export const result = signal<TraceResult | null>(null);
/** The browser's own decode of the file, drawn behind ours. */
export const ghost = signal<ImageBitmap | null>(null);

/** The current step: everything up to and including it has been decoded. */
export const step = signal(0);
export const playing = signal(false);
/** Steps per second when playing. */
export const speed = signal(600);

/**
 * Y, U and V views show any combination of planes, with the others neutral.
 * 'pred' shows the prediction of blocks that don't use a palette, 'palette'
 * the colours of blocks that do, and 'pred-palette' both.
 */
export type PlaneView =
  | 'rgb'
  | 'y'
  | 'u'
  | 'v'
  | 'y-u'
  | 'y-v'
  | 'u-v'
  | 'y-u-v'
  | 'pred'
  | 'palette'
  | 'pred-palette'
  | 'residual'
  | 'diff';
export const planeView = signal<PlaneView>('rgb');
export const ghostOpacity = signal(0.25);

export type OverlayId =
  | 'blocks'
  | 'tx'
  | 'modes'
  | 'txtype'
  | 'bits'
  | 'qindex'
  | 'skip'
  | 'vectors'
  | 'deblock'
  | 'cdef'
  | 'lr'
  | 'tiles';
export const overlays = signal<ReadonlySet<OverlayId>>(new Set());

export function toggleOverlay(id: OverlayId) {
  const next = new Set(overlays.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  overlays.value = next;
}

/** View transform: image pixels to CSS pixels. */
export const zoom = signal(1);
export const pan = signal({ x: 0, y: 0 });
/** Set when the view should be refitted to the image. */
export const fitRequest = signal(0);

/** The image position (decoded luma pixels) under the pointer. */
export const hoverPos = signal<{ x: number; y: number } | null>(null);

/**
 * Pixels shown in place of one transform block's reconstruction, at one step:
 * the residual part-way built up. Position and size are in the plane's pixels.
 */
export interface Patch {
  step: number;
  image: number;
  frame: number;
  plane: number;
  x: number;
  y: number;
  w: number;
  h: number;
  data: Uint16Array;
}
export const patch = signal<Patch | null>(null);

export const timeline = computed(() => result.value?.timeline ?? null);
export const currentStage = computed(() => {
  const tl = timeline.value;
  if (!tl) return null;
  return tl.stages[tl.stage[Math.min(step.value, tl.count - 1)]];
});

export function setStep(s: number) {
  const tl = timeline.value;
  if (!tl) return;
  step.value = Math.max(0, Math.min(tl.count - 1, Math.round(s)));
}

let worker: Worker | undefined;

export async function openFile(f: LoadedFile) {
  playing.value = false;
  file.value = f;
  result.value = null;
  error.value = null;
  ghost.value?.close();
  ghost.value = null;
  status.value = 'Starting…';
  createImageBitmap(new Blob([f.bytes as BlobPart], { type: 'image/avif' }), { colorSpaceConversion: 'none' })
    .then((bmp) => {
      if (file.value === f) ghost.value = bmp;
    })
    .catch(() => {
      // The browser couldn't decode it; there's just no ghost.
    });

  worker?.terminate();
  worker = new Worker(new URL('./decode/trace.worker.ts', import.meta.url), { type: 'module' });
  const w = worker;
  w.onmessage = ({ data }: MessageEvent<TraceResponse>) => {
    if (w !== worker) return;
    if (data.type === 'progress') status.value = data.message;
    else if (data.type === 'error') {
      status.value = null;
      error.value = data.message;
    } else {
      status.value = null;
      result.value = data.result;
      // Turn off views and overlays that have nothing to show for this file.
      const u = unavailable(data.result);
      if (!viewAvailable(u, planeView.value)) planeView.value = 'rgb';
      if ([...overlays.value].some((id) => u.overlays.has(id))) {
        overlays.value = new Set([...overlays.value].filter((id) => !u.overlays.has(id)));
      }
      // Start at the end, showing the final image.
      const tl = data.result.timeline;
      step.value = tl.count - 1;
      fitRequest.value++;
      console.info(`Traced in ${Math.round(data.ms)} ms: ${tl.count} steps, ${tl.totalBits / 8} bytes.`);
    }
  };
  w.postMessage({ type: 'trace', bytes: f.bytes.slice() });
}

export async function openExample(name: string) {
  status.value = 'Downloading…';
  const res = await fetch(`./examples/${name}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await openFile({ name, bytes });
}

// Playback.
let raf = 0;
effect(() => {
  cancelAnimationFrame(raf);
  if (!playing.value) return;
  // Playing from the end (where a file opens) starts again from the beginning.
  const tl = timeline.peek();
  if (tl && step.peek() >= tl.count - 1) step.value = 0;
  let last = performance.now();
  let carry = 0;
  const tick = (now: number) => {
    const tl = timeline.value;
    if (!tl) return;
    carry += ((now - last) / 1000) * speed.value;
    last = now;
    const n = Math.floor(carry);
    carry -= n;
    if (n) {
      if (step.value >= tl.count - 1) {
        playing.value = false;
        return;
      }
      setStep(step.value + n);
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
});
