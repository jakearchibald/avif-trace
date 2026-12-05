import { useComputed, useSignalEffect } from '@preact/signals';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { currentStage, playing, setStep, speed, step, timeline } from '../state.ts';
import { StepKind, type Timeline as TL, type StageKind } from '../timeline.ts';

export const STAGE_COLOURS: Record<StageKind, string> = {
  container: '#8a8f98',
  headers: '#c7a14a',
  tiles: '#4a90d9',
  'deblock-v': '#5bbf7a',
  'deblock-h': '#3fa35f',
  cdef: '#d9774a',
  superres: '#b07ad9',
  lr: '#b84ad9',
  grain: '#d94a8f',
  compose: '#d9d24a',
};

/** Segment layout: stages get width by step count, with a minimum so small ones stay clickable. */
function layout(tl: TL) {
  const min = tl.count * Math.min(0.02, 0.5 / Math.max(1, tl.stages.length));
  const weights = tl.stages.map((s) => Math.max(s.stepEnd - s.stepStart, min));
  const total = weights.reduce((a, b) => a + b, 0);
  let at = 0;
  return tl.stages.map((s, i) => {
    const start = at / total;
    at += weights[i];
    return { stage: s, index: i, start, end: at / total };
  });
}

type Segment = ReturnType<typeof layout>[number];

function stepToFraction(segs: Segment[], tl: TL, s: number) {
  const i = tl.stage[Math.min(s, tl.count - 1)];
  const seg = segs[i];
  const len = seg.stage.stepEnd - seg.stage.stepStart;
  const f = len > 1 ? (s - seg.stage.stepStart) / (len - 1) : 0;
  return seg.start + f * (seg.end - seg.start);
}

function fractionToStep(segs: Segment[], f: number) {
  const seg = segs.find((g) => f < g.end) ?? segs[segs.length - 1];
  const t = Math.max(0, Math.min(1, (f - seg.start) / (seg.end - seg.start)));
  const len = seg.stage.stepEnd - seg.stage.stepStart;
  return seg.stage.stepStart + Math.round(t * (len - 1));
}

// --- Navigation.

function findStep(tl: TL, from: number, dir: 1 | -1, test: (s: number) => boolean) {
  for (let s = from + dir; s >= 0 && s < tl.count; s += dir) if (test(s)) return s;
  return from;
}

export function nav(kind: 'step' | 'block' | 'sb' | 'stage', dir: 1 | -1) {
  const tl = timeline.peek();
  if (!tl) return;
  const s = step.peek();
  if (kind === 'step') return setStep(s + dir);
  if (kind === 'block') return setStep(findStep(tl, s, dir, (i) => tl.kind[i] === StepKind.Block || tl.kind[i] === StepKind.FilterRow));
  if (kind === 'stage') {
    const i = tl.stage[s];
    const st = tl.stages[i];
    if (dir < 0 && s > st.stepStart) return setStep(st.stepStart);
    const next = tl.stages[i + dir];
    return setStep(next ? next.stepStart : dir > 0 ? tl.count - 1 : 0);
  }
  // Superblocks: within a tile stage, use the frame's superblock starts; elsewhere, by stage.
  const image = tl.image[s];
  const ft = image !== 255 ? tl.sections[image]?.frames[tl.frame[s]] : undefined;
  if (ft && ft.sbSteps.length && s >= ft.tileStepStart && s < ft.tileStepEnd) {
    const sb = ft.sbSteps;
    if (dir > 0) {
      const next = sb.find((x) => x > s);
      return setStep(next ?? ft.tileStepEnd);
    }
    let prev = ft.tileStepStart;
    for (const x of sb) if (x < s) prev = x;
    return setStep(prev);
  }
  return nav('block', dir);
}

export function Timeline() {
  const tl = timeline.value;
  if (!tl) return <div class="timeline empty" />;
  return <TimelineInner tl={tl} />;
}

function TimelineInner({ tl }: { tl: TL }) {
  const segs = useMemo(() => layout(tl), [tl]);
  const barRef = useRef<HTMLDivElement>(null);
  const cursorLeft = useComputed(() => `left: ${(stepToFraction(segs, tl, step.value) * 100).toFixed(4)}%`);
  const stageMin = useComputed(() => currentStage.value?.stepStart ?? 0);
  const stageMax = useComputed(() => Math.max((currentStage.value?.stepEnd ?? 1) - 1, stageMin.value));
  const label = useComputed(() => {
    const st = currentStage.value;
    const s = step.value;
    return `${st?.label ?? ''} · step ${(s - (st?.stepStart ?? 0) + 1).toLocaleString()} of ${((st?.stepEnd ?? 0) - (st?.stepStart ?? 0)).toLocaleString()}`;
  });
  const totalLabel = useComputed(() => `${(step.value + 1).toLocaleString()} / ${tl.count.toLocaleString()}`);
  const playLabel = useComputed(() => (playing.value ? 'Pause' : 'Play'));
  const speedValue = useComputed(() => String(speed.value));

  const seekTo = (e: PointerEvent) => {
    const r = barRef.current!.getBoundingClientRect();
    setStep(fractionToStep(segs, (e.clientX - r.left) / r.width));
  };

  return (
    <div class="timeline">
      <div
        class="stage-bar"
        ref={barRef}
        onPointerDown={(e) => {
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
          seekTo(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1) seekTo(e);
        }}
      >
        {segs.map((g) => (
          <div
            key={g.index}
            class="segment"
            style={{
              left: `${g.start * 100}%`,
              width: `${(g.end - g.start) * 100}%`,
              background: STAGE_COLOURS[g.stage.kind],
            }}
            title={`${g.stage.label} (${(g.stage.stepEnd - g.stage.stepStart).toLocaleString()} steps)`}
          >
            <span>{g.stage.label}</span>
          </div>
        ))}
        <div class="cursor" style={cursorLeft} />
      </div>
      <div class="transport">
        <button type="button" title="Previous stage (Page Up)" onClick={() => nav('stage', -1)}>⏮</button>
        <button type="button" title="Previous superblock (Alt+←)" onClick={() => nav('sb', -1)}>⏪</button>
        <button type="button" title="Previous block (Shift+←)" onClick={() => nav('block', -1)}>◀◀</button>
        <button type="button" title="Previous step (←)" onClick={() => nav('step', -1)}>◀</button>
        <button type="button" class="play" title="Play/pause (Space)" onClick={() => (playing.value = !playing.value)}>
          {playLabel}
        </button>
        <button type="button" title="Next step (→)" onClick={() => nav('step', 1)}>▶</button>
        <button type="button" title="Next block (Shift+→)" onClick={() => nav('block', 1)}>▶▶</button>
        <button type="button" title="Next superblock (Alt+→)" onClick={() => nav('sb', 1)}>⏩</button>
        <button type="button" title="Next stage (Page Down)" onClick={() => nav('stage', 1)}>⏭</button>
        <label class="speed">
          Speed
          <select
            value={speedValue}
            onChange={(e) => (speed.value = Number((e.currentTarget as HTMLSelectElement).value))}
          >
            {[10, 60, 600, 6000, 60000, 600000].map((v) => (
              <option key={v} value={String(v)}>
                {v.toLocaleString()} steps/s
              </option>
            ))}
          </select>
        </label>
        <input
          class="fine"
          type="range"
          min={stageMin}
          max={stageMax}
          value={step}
          onInput={(e) => setStep(Number((e.currentTarget as HTMLInputElement).value))}
          title="Scrub within the current stage"
        />
        <span class="step-label">{label}</span>
        <span class="step-total">{totalLabel}</span>
      </div>
      <Keys />
    </div>
  );
}

function Keys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea') && !(t instanceof HTMLInputElement && t.type === 'range')) return;
      const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (dir) {
        e.preventDefault();
        nav(e.altKey ? 'sb' : e.shiftKey ? 'block' : 'step', dir);
      } else if (e.key === 'PageDown' || e.key === ']') {
        e.preventDefault();
        nav('stage', 1);
      } else if (e.key === 'PageUp' || e.key === '[') {
        e.preventDefault();
        nav('stage', -1);
      } else if (e.key === 'Home') {
        setStep(0);
      } else if (e.key === 'End') {
        setStep(Number.MAX_SAFE_INTEGER);
      } else if (e.key === ' ' && !t.closest('button')) {
        e.preventDefault();
        playing.value = !playing.value;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // A new file starts paused.
  useSignalEffect(() => {
    void timeline.value;
    playing.value = false;
  });
  return null;
}
