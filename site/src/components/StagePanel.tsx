import { useComputed } from '@preact/signals';
import { STAGE_EXPLANATIONS } from '../explanations.ts';
import { currentStage } from '../state.ts';

export function StagePanel() {
  const kind = useComputed(() => currentStage.value?.kind ?? null);
  const label = useComputed(() => currentStage.value?.label ?? '');
  const k = kind.value;
  if (!k) return null;
  const e = STAGE_EXPLANATIONS[k];
  return (
    <section class="stage-panel">
      <h2>{e.title}</h2>
      <p class="stage-label">{label}</p>
      {e.paragraphs.map((p, i) => (
        <p key={i}>{p}</p>
      ))}
      <p class="links">
        {e.links.map(([text, href]) => (
          <a key={href} href={href} target="_blank" rel="noopener">
            {text}
          </a>
        ))}
      </p>
    </section>
  );
}
