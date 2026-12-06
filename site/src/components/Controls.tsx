import { useComputed } from '@preact/signals';
import { MODE_LEGEND } from '../render/overlays.ts';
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
  ['modes', 'Modes'],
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
  return (
    <button type="button" aria-pressed={pressed} title={title} onClick={() => clickView(id)}>
      {label}
    </button>
  );
}

function OverlayToggle({ id, label }: { id: OverlayId; label: string }) {
  const on = useComputed(() => overlays.value.has(id));
  return (
    <button type="button" aria-pressed={on} onClick={() => toggleOverlay(id)}>
      {label}
    </button>
  );
}

function css(c: number) {
  return `rgba(${c & 255}, ${(c >> 8) & 255}, ${(c >> 16) & 255}, ${((c >>> 24) / 255).toFixed(2)})`;
}

export function Legend() {
  const show = useComputed(() => overlays.value.has('modes'));
  if (!show.value) return null;
  return (
    <ul class="legend">
      {MODE_LEGEND.map(([label, c]) => (
        <li key={label}>
          <i style={{ background: css(c) }} />
          {label}
        </li>
      ))}
    </ul>
  );
}
