import { render } from 'preact';
import { useEffect } from 'preact/hooks';
import { BitMeter } from './components/BitMeter.tsx';
import { EXAMPLES, FileControls, Legend, openLocalFile, ViewControls } from './components/Controls.tsx';
import { HexView } from './components/HexView.tsx';
import { Inspector } from './components/Inspector.tsx';
import { StagePanel } from './components/StagePanel.tsx';
import { Timeline } from './components/Timeline.tsx';
import { Viewer } from './components/Viewer.tsx';
import { error, openExample, status } from './state.ts';
import './styles.css';

function App() {
  useEffect(() => {
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      const f = e.dataTransfer?.files[0];
      if (!f) return;
      e.preventDefault();
      openLocalFile(f);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, []);

  return (
    <div class="app">
      <header>
        <h1>AVIF trace</h1>
        <FileControls />
      </header>
      <ViewControls />
      <main>
        <div class="stage">
          <Viewer />
          <Legend />
          <Notice />
        </div>
        <aside>
          <StagePanel />
          <Inspector />
          <HexView />
        </aside>
      </main>
      <footer>
        <Timeline />
        <BitMeter />
      </footer>
    </div>
  );
}

function Notice() {
  const e = error.value;
  const s = status.value;
  if (!e && !s) return null;
  return <div class={e ? 'notice error' : 'notice'}>{e ?? s}</div>;
}

render(<App />, document.getElementById('app')!);
openExample(EXAMPLES[0].name);
