import { useComputed } from '@preact/signals';
import { unavailable } from '../available.ts';
import { heat, heatScale, MODE_LEGEND, RESIDUAL_LEGEND } from '../render/overlays.ts';
import {
  file,
  fitRequest,
  ghostOpacity,
  openExample,
  openFile,
  type OverlayId,
  overlays,
  type PlaneView,
  planeView,
  result,
  step,
  toggleOverlay,
  zoom,
} from '../state.ts';

export const EXAMPLES = [
  { name: 'fox-content-width.avif', label: 'Photo (fox)' },
  { name: 'mdn-light.avif', label: 'Screenshot with alpha (MDN)' },
];

export async function openLocalFile(f: File) {
  await openFile({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
}

export function FileControls() {
  const name = useComputed(() => file.value?.name ?? '');
  return (
    <div class="file-controls">
      <label class="button">
        Open AVIF…
        <input
          type="file"
          accept=".avif,image/avif"
          hidden
          onChange={(e) => {
            const f = (e.currentTarget as HTMLInputElement).files?.[0];
            if (f) openLocalFile(f);
            (e.currentTarget as HTMLInputElement).value = '';
          }}
        />
      </label>
      <span class="muted">or drop one here. Examples:</span>
      {EXAMPLES.map((ex) => (
        <button key={ex.name} type="button" onClick={() => openExample(ex.name)}>
          {ex.label}
        </button>
      ))}
      <span class="file-name">{name}</span>
    </div>
  );
}

type ViewButtonInfo = [PlaneView, string, string];

/** Each entry is a button, or a joined set of buttons that can be on together. */
const VIEWS: (ViewButtonInfo | ViewButtonInfo[])[] = [
  ['rgb', 'Image', 'The image, as decoded so far'],
  [
    ['y', 'Y', 'Luma (brightness)'],
    ['u', 'U', 'Blue-difference chroma'],
    ['v', 'V', 'Red-difference chroma'],
  ],
  [
    ['pred', 'Prediction', 'The prediction of blocks that don’t use a palette, without the residual'],
    ['palette', 'Palette', 'The palette colours of blocks that use one, without the residual'],
  ],
  ['residual', 'Residual', 'Reconstruction minus prediction (grey is zero)'],
  ['diff', 'Filter change', 'What the filters so far have changed, amplified ×8 (black where nothing changed)'],
];

/** The parts of each joined set, in the order they're named in a PlaneView. */
const JOINED = VIEWS.filter((v): v is ViewButtonInfo[] => Array.isArray(v[0])).map((set) => set.map(([id]) => id));

function partsOf(view: PlaneView) {
  const parts = view.split('-') as PlaneView[];
  return JOINED.find((set) => parts.every((p) => set.includes(p))) ? parts : [view];
}

const OVERLAYS: [OverlayId, string][] = [
  ['blocks', 'Blocks'],
  ['tx', 'Transforms'],
  ['modes', 'Prediction mode'],
  ['txtype', 'Residual mode'],
  ['bits', 'Bits'],
  ['qindex', 'qindex'],
  ['skip', 'Skip'],
  ['vectors', 'Vectors'],
  ['deblock', 'Deblock edges'],
  ['cdef', 'CDEF'],
  ['lr', 'Restoration'],
  ['tiles', 'Tiles'],
];

export function ViewControls() {
  const zoomLabel = useComputed(() => `${Math.round(zoom.value * 100)}%`);
  const ghostValue = useComputed(() => String(ghostOpacity.value));
  return (
    <div class="view-controls">
      <div class="group" aria-label="View">
        {VIEWS.map((v) =>
          Array.isArray(v[0]) ? (
            <span key={v[0][0]} class="joined">
              {(v as ViewButtonInfo[]).map(([id, label, title]) => (
                <ViewButton key={id} id={id} label={label} title={title} />
              ))}
            </span>
          ) : (
            <ViewButton key={v[0]} id={v[0] as PlaneView} label={v[1] as string} title={v[2] as string} />
          ),
        )}
      </div>
      <div class="group overlays" aria-label="Overlays">
        {OVERLAYS.map(([id, label]) => (
          <OverlayToggle key={id} id={id} label={label} />
        ))}
      </div>
      <label>
        Ghost
        <input
          type="range"
          min="0"
          max="1"
          step="0.05"
          value={ghostValue}
          onInput={(e) => (ghostOpacity.value = Number((e.currentTarget as HTMLInputElement).value))}
          title="Opacity of the browser’s own decode, drawn behind"
        />
      </label>
      <button type="button" onClick={() => fitRequest.value++} title="Fit the image to the view">
        Fit
      </button>
      <span class="muted">{zoomLabel}</span>
    </div>
  );
}

// Within a joined set, a click toggles that part while another part is on.
function clickView(id: PlaneView) {
  const set = JOINED.find((s) => s.includes(id));
  const current = partsOf(planeView.value);
  if (!set || !current.every((p) => set.includes(p))) {
    planeView.value = id;
    return;
  }
  const parts = set.filter((p) => (p === id ? !current.includes(p) : current.includes(p)));
  // Turning off the only one does nothing.
  if (parts.length) planeView.value = parts.join('-') as PlaneView;
}

function ViewButton({ id, label, title }: { id: PlaneView; label: string; title: string }) {
  const pressed = useComputed(() => partsOf(planeView.value).includes(id));
  const why = useComputed(() => (result.value ? unavailable(result.value).views.get(id) : undefined));
  const shownTitle = useComputed(() => why.value ?? title);
  const disabled = useComputed(() => !!why.value);
  return (
    <button type="button" aria-pressed={pressed} title={shownTitle} disabled={disabled} onClick={() => clickView(id)}>
      {label}
    </button>
  );
}

function OverlayToggle({ id, label }: { id: OverlayId; label: string }) {
  const on = useComputed(() => overlays.value.has(id));
  const why = useComputed(() => (result.value ? unavailable(result.value).overlays.get(id) : undefined));
  const disabled = useComputed(() => !!why.value);
  return (
    <button type="button" aria-pressed={on} title={why} disabled={disabled} onClick={() => toggleOverlay(id)}>
      {label}
    </button>
  );
}

function css(c: number) {
  return `rgba(${c & 255}, ${(c >> 8) & 255}, ${(c >> 16) & 255}, ${((c >>> 24) / 255).toFixed(2)})`;
}

const RAMP = `linear-gradient(to right, ${Array.from({ length: 9 }, (_, i) => css(heat(i / 8, 1))).join(', ')})`;

/** The frame the current step belongs to, or the first one before decoding starts. */
function currentFrame() {
  const res = result.value;
  if (!res) return null;
  const tl = res.timeline;
  const s = Math.min(step.value, tl.count - 1);
  const image = tl.image[s] !== 255 ? tl.image[s] : 0;
  const frames = tl.sections[image]?.frames ?? [];
  return { res, ft: frames[tl.image[s] !== 255 ? tl.frame[s] : 0] ?? frames.find(Boolean) };
}

const format = (n: number) => (n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(1) : n.toFixed(2));

function Swatches({ entries }: { entries: [string, number][] }) {
  return (
    <ul>
      {entries.map(([label, c]) => (
        <li key={label}>
          <i style={{ background: css(c) }} />
          {label}
        </li>
      ))}
    </ul>
  );
}

export function Legend() {
  const keys = useComputed(() => {
    const on = overlays.value;
    const cur = currentFrame();
    const heats: { label: string; lo: string; mid: string; hi: string }[] = [];
    if (cur?.ft) {
      if (on.has('bits')) {
        // The ramp is square-root, so its middle is a quarter of the top.
        const { hi } = heatScale(cur.res, cur.ft, 'bits');
        heats.push({ label: 'Bits per pixel (block’s modes and coefficients)', lo: '0', mid: format(hi / 4), hi: `${format(hi)}+` });
      }
      if (on.has('qindex')) {
        const { lo, hi } = heatScale(cur.res, cur.ft, 'qindex');
        heats.push({ label: 'qindex (higher is coarser)', lo: String(lo), mid: String(Math.round((lo + hi) / 2)), hi: String(hi) });
      }
    }
    return { modes: on.has('modes'), residual: on.has('txtype'), heats };
  });
  const { modes, residual, heats } = keys.value;
  if (!modes && !residual && !heats.length) return null;
  return (
    <div class="legend">
      {modes ? <Swatches entries={MODE_LEGEND} /> : null}
      {residual ? <Swatches entries={RESIDUAL_LEGEND} /> : null}
      {heats.map((h) => (
        <div key={h.label} class="heat-key">
          <div>{h.label}</div>
          <div class="ramp" style={{ background: RAMP }} />
          <div class="ends">
            <span>{h.lo}</span>
            <span>{h.mid}</span>
            <span>{h.hi}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
