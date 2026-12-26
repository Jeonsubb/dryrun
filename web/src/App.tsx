import { useEffect, useState } from 'react';
import { About } from './About';
import { Controls } from './Controls';
import { Incident } from './Incident';
import { useDryrun } from './store';
import { Storefront } from './Storefront';

export function App() {
  const api = useDryrun();
  const { state, dismiss } = api;
  const models = state.meta?.providers ?? [];
  const [about, setAbout] = useState(false);

  useEffect(() => {
    if (!state.notice) return;
    const t = window.setTimeout(dismiss, 6000);
    return () => window.clearTimeout(t);
  }, [state.notice, dismiss]);

  return (
    <>
      <header className="top">
        <div className="brand">
          <strong>Dryrun</strong>
          <span>On-call agents that try every fix on a copy of production before they touch production.</span>
        </div>
        <div className="top-right">
          <span className="model" title={models.map((m) => `${m.provider}: ${m.fast} / ${m.smart}`).join('\n')}>
            {state.meta === null
              ? ''
              : state.meta.offlineOnly
                ? 'No model connected: rule planner answers'
                : `Model: ${models[0]!.smart}${models.length > 1 ? ` + ${models.length - 1} fallback` : ''}`}
          </span>
          <button className="link" onClick={() => setAbout(true)}>
            How it works
          </button>
        </div>
      </header>

      {state.conn !== 'live' && (
        <p className="banner" role="status">
          {state.conn === 'connecting' && 'Setting up your private copy of the storefront.'}
          {state.conn === 'lost' && 'Connection lost. Reconnecting.'}
          {state.conn === 'full' && 'Every demo slot is taken right now. Trying again in a few seconds.'}
        </p>
      )}
      {state.notice && (
        <p className="banner warn" role="alert">
          {state.notice}
        </p>
      )}

      <div className="layout">
        <Controls api={api} />
        <main>
          <Storefront state={state} />
          <Incident api={api} onAbout={() => setAbout(true)} />
        </main>
      </div>
      {about && <About onClose={() => setAbout(false)} />}
    </>
  );
}
