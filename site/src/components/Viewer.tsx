import { effect } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { blockAt } from '../inspect.ts';
import { copyMarksAt, sourceMarks } from '../predict/at-step.ts';
import { stepMaps } from '../render/overlays.ts';
import { Renderer, requestDevice } from '../render/renderer.ts';
import { apply, type FrameDraw, framesAt, geometry, highlightAt, invert } from '../render/scene.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import {
  error,
  fitRequest,
  gain,
  ghost,
  ghostOpacity,
  hoverPos,
  overlays,
  pan,
  patch,
  planeView,
  result,
  setStep,
  step,
  zoom,
} from '../state.ts';

/** The frame under a decoded-image position, and the position within it in the frame's luma pixels. */
export function frameAtPoint(res: TraceResult, draws: FrameDraw[], x: number, y: number) {
  for (const d of draws) {
    const lx = x - d.offset[0];
    const ly = y - d.offset[1];
    if (lx < 0 || ly < 0 || lx >= d.size[0] || ly >= d.size[1]) continue;
    const fx = (lx * d.ft.width) / d.size[0];
    const fy = (ly * d.ft.height) / d.size[1];
    return { draw: d, x: fx, y: fy, block: blockAt(res, d.ft, fx, fy) };
  }
  return null;
}

export function Viewer() {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const wrap = wrapRef.current!;
    const canvas = canvasRef.current!;
    let renderer: Renderer | null = null;
    let disposed = false;
    let raf = 0;

    const draw = () => {
      raf = 0;
      if (!renderer) return;
      const res = result.peek();
      const s = step.peek();
      let highlight: [number, number, number, number][] = [];
      let marks: ReturnType<typeof sourceMarks> = [];
      if (res) {
        const draws = framesAt(res, Math.min(s, res.timeline.count - 1), planeView.peek());
        highlight = highlightAt(res, s, draws);
        const at = Math.min(s, res.timeline.count - 1);
        marks = [...sourceMarks(res, at, draws), ...copyMarksAt(res, at, draws)];
      }
      renderer.render({
        step: s,
        view: planeView.peek(),
        zoom: zoom.peek(),
        pan: pan.peek(),
        ghostOpacity: ghostOpacity.peek(),
        gain: gain.peek(),
        overlays: overlays.peek(),
        highlight,
        marks,
        patch: patch.peek(),
      });
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };

    const start = async () => {
      try {
        const device = await requestDevice();
        if (disposed) {
          device.destroy();
          return;
        }
        renderer = new Renderer(device, canvas);
        renderer.setResult(result.peek());
        renderer.setGhost(ghost.peek());
        resize();
        schedule();
        device.lost.then((info) => {
          if (disposed || info.reason === 'destroyed') return;
          // Everything is kept on the CPU, so a new device can be filled from scratch.
          console.warn('WebGPU device lost, recreating:', info.message);
          renderer = null;
          start();
        });
      } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    };

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      renderer?.resize(wrap.clientWidth * dpr, wrap.clientHeight * dpr);
      schedule();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const fit = () => {
      const res = result.peek();
      if (!res) return;
      const [w, h] = geometry(res, res.timeline.count - 1).displaySize;
      const cw = wrap.clientWidth;
      const ch = wrap.clientHeight;
      const z = Math.min((cw - 32) / w, (ch - 32) / h);
      zoom.value = z > 0 ? z : 1;
      pan.value = { x: (cw - w * zoom.peek()) / 2, y: (ch - h * zoom.peek()) / 2 };
    };

    const disposers = [
      effect(() => {
        const r = result.value;
        renderer?.setResult(r);
        schedule();
      }),
      effect(() => {
        const g = ghost.value;
        renderer?.setGhost(g);
        schedule();
      }),
      effect(() => {
        // After layout: the footer appears along with the result, shrinking the view.
        if (fitRequest.value) requestAnimationFrame(fit);
      }),
      effect(() => {
        // Subscribe to everything the drawing reads.
        void [step.value, planeView.value, zoom.value, pan.value, ghostOpacity.value, gain.value, overlays.value, patch.value];
        schedule();
      }),
    ];

    start();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      disposers.forEach((d) => d());
      renderer?.destroy();
    };
  }, []);

  // --- Pointer handling: drag to pan, wheel to zoom, click to seek.
  const drag = useRef<{ x: number; y: number; moved: boolean; id: number } | null>(null);

  const decodedAt = (e: PointerEvent | MouseEvent) => {
    const res = result.peek();
    if (!res) return null;
    const rect = canvasRef.current!.getBoundingClientRect();
    const dx = (e.clientX - rect.left - pan.peek().x) / zoom.peek();
    const dy = (e.clientY - rect.top - pan.peek().y) / zoom.peek();
    const geo = geometry(res, Math.min(step.peek(), res.timeline.count - 1));
    if (dx < 0 || dy < 0 || dx >= geo.displaySize[0] || dy >= geo.displaySize[1]) return null;
    const [x, y] = apply(invert(geo.decToDisp), dx, dy);
    return { x, y, res };
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = drag.current;
    if (d && d.id === e.pointerId) {
      const mx = e.clientX - d.x;
      const my = e.clientY - d.y;
      if (d.moved || Math.abs(mx) + Math.abs(my) > 3) {
        d.moved = true;
        pan.value = { x: pan.peek().x + mx, y: pan.peek().y + my };
        d.x = e.clientX;
        d.y = e.clientY;
      }
      return;
    }
    const p = decodedAt(e);
    hoverPos.value = p ? { x: p.x, y: p.y } : null;
  };
  const onPointerUp = (e: PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.moved) return;
    const p = decodedAt(e);
    if (!p) return;
    const tl = p.res.timeline;
    const hit = frameAtPoint(p.res, framesAt(p.res, Math.min(step.peek(), tl.count - 1), planeView.peek()), p.x, p.y);
    if (!hit || hit.block < 0) return;
    // Clicking a block seeks to it: its step shows everything about it.
    const s = stepMaps(p.res, hit.draw.image).blockStep[hit.block];
    if (s >= 0) setStep(s);
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const rect = canvasRef.current!.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    // Trackpad pinches arrive as ctrl+wheel with small deltas; scale them up.
    const delta = e.ctrlKey ? e.deltaY * 5 : e.deltaY;
    const k = Math.exp(-delta * 0.002);
    zoomAround(px, py, k);
  };
  const onDblClick = (e: MouseEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    zoomAround(e.clientX - rect.left, e.clientY - rect.top, e.shiftKey ? 0.5 : 2);
  };

  useEffect(() => {
    // Wheel listeners must be non-passive to stop the page zooming.
    const c = canvasRef.current!;
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => c.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <div class="viewer" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => (hoverPos.value = null)}
        onDblClick={onDblClick}
      />
    </div>
  );
}

function zoomAround(px: number, py: number, k: number) {
  const z = zoom.peek();
  const next = Math.max(0.02, Math.min(256, z * k));
  const kk = next / z;
  const p = pan.peek();
  zoom.value = next;
  pan.value = { x: px - (px - p.x) * kk, y: py - (py - p.y) * kk };
}
