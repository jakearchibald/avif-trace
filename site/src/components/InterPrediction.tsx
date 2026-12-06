import { useMemo } from 'preact/hooks';
import { COMPOUND_TYPES, INTERP_FILTERS, MOTION_MODES } from '../decode/av1.ts';
import { STAGE } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import { filterKernel, type InterRef, interInfo, referenceStage } from '../predict/inter.ts';
import { stagePixels } from '../predict/intrabc.ts';
import { Preview, Taps } from './Preview.tsx';

const FILTER_NOTES = ['a balanced 8-tap filter', 'a softer filter, for noisy or blurry areas', 'a sharper filter, for detailed areas', 'a 2-tap average'];

function phaseText(p: number) {
  return p ? `${p}/16 px` : 'whole pixel';
}

export function InterPrediction({ res, image, block }: { res: TraceResult; image: number; block: number }) {
  const info = useMemo(() => interInfo(res, image, block), [res, image, block]);
  const previews = useMemo(() => {
    if (!info) return null;
    return {
      refs: info.refs.map((r) => (r.frame >= 0 ? stagePixels(res, image, r.frame, referenceStage(res, image, r.frame), r.src) : null)),
      pred: stagePixels(res, image, info.frame, STAGE.PRED, info.dst),
      final: stagePixels(res, image, info.frame, STAGE.RECON, info.dst),
    };
  }, [info]);
  if (!info || !previews) return null;
  const width = info.dst[2];
  const first = info.refs[0] as InterRef | undefined;
  const compound = info.refs.length > 1;
  return (
    <div class="inter-pred">
      <h3>Inter prediction</h3>
      <p>
        This block is predicted from an earlier frame (in a layered AVIF, an earlier layer)
        {first ? `, moved by its motion vector (${first.dx}, ${first.dy} px)` : ''}. Only the vector is coded, so a good
        match costs very few bits.
        {first?.scaled ? ' The reference is a different size, so the vector is scaled to it.' : ''}
      </p>
      <div class="copy-previews plain">
        {info.refs.map((r, i) => (
          <Preview key={i} image={previews.refs[i]} label={`${r.name} (frame ${r.frame})`} />
        ))}
        <span class="arrow">→</span>
        <Preview image={previews.pred} label="Prediction" />
        <span class="arrow">→</span>
        <Preview image={previews.final} label="Final" />
      </div>
      {compound ? (
        <p class="muted">
          Two references are combined ({COMPOUND_TYPES[info.compound] ?? info.compound}): averaging two predictions
          cancels some of the noise in each.
        </p>
      ) : null}
      {info.interintra ? <p class="muted">The prediction is blended with an intra prediction (inter-intra).</p> : null}
      {info.motionMode ? (
        <p class="muted">
          Motion mode {MOTION_MODES[info.motionMode]}:{' '}
          {info.motionMode === 1
            ? 'the edges are blended with predictions made using the neighbouring blocks’ vectors, to hide seams.'
            : 'the reference is warped (rotated, scaled or sheared), not just shifted, using a model from the neighbours’ vectors.'}
        </p>
      ) : null}
      {first ? (
        <>
          <h3>Sub-pixel interpolation</h3>
          <p>
            Vectors are in ⅛ pixels, so the source usually falls between pixels. Each predicted pixel is a weighted sum of
            the 8 pixels around it, first across, then down. Horizontally {phaseText(first.phaseX)}, vertically{' '}
            {phaseText(first.phaseY)}.
            {first.scaled ? ' The reference is scaled, so the phase changes from pixel to pixel; these are the first pixel’s.' : ''}
            {info.motionMode === 2 ? ' Warped blocks use their own per-pixel filters instead; these are for the plain shift.' : ''}
          </p>
          <div class="taps-row">
            <Taps centre={3} taps={filterKernel(info.filterX, width)[first.phaseX]} label={`Across: ${INTERP_FILTERS[info.filterX]}`} />
            <Taps centre={3} taps={filterKernel(info.filterY, width)[first.phaseY]} label={`Down: ${INTERP_FILTERS[info.filterY]}`} />
          </div>
          <p class="muted">
            Across uses {FILTER_NOTES[info.filterX] ?? 'a filter'}
            {info.filterY !== info.filterX ? `; down uses ${FILTER_NOTES[info.filterY] ?? 'another'}` : ''}. Taps can be
            negative (orange), which sharpens.{width <= 4 ? ' Blocks 4 pixels wide use shorter, 4-tap versions.' : ''}
          </p>
        </>
      ) : null}
    </div>
  );
}
