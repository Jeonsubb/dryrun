import { useEffect, useRef, useState } from 'react';
import { About } from './About';
import { Controls } from './Controls';
import { Incident } from './Incident';
import { ModelDialog } from './ModelDialog';
import { useDryrun } from './store';
import { Storefront } from './Storefront';

export function App() {
  const api = useDryrun();
  const { state, dismiss, playScenario } = api;
  const models = state.meta?.providers ?? [];
  const recording = state.meta?.recording;
  const [about, setAbout] = useState(false);
  const [connecting, setConnecting] = useState(false);

  // A link like ?play=mask starts that situation as soon as the storefront is there.
  const wanted = useRef(new URLSearchParams(window.location.search).get('play'));
  useEffect(() => {
    if (!wanted.current || state.conn !== 'live') return;
    void playScenario(wanted.current);
    wanted.current = null;
    window.history.replaceState(null, '', window.location.pathname);
  }, [state.conn, playScenario]);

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
          <span
            className="model"
            title={recording ? `Answers this model gave on ${recording.machine}, ${recording.recordedAt}. Everything else on this page happens live.` : models.map((m) => `${m.provider}: ${m.fast} / ${m.smart}`).join('\n')}
          >
            {state.meta === null
              ? ''
              : recording
                ? `Model: ${recording.model}, recorded`
                : state.meta.offlineOnly
                  ? 'No model connected: rule planner answers'
                  : `Model: ${models[0]!.smart}${models.length > 1 ? ` + ${models.length - 1} fallback` : ''}, live`}
          </span>
          {state.meta?.inBrowser && (
            <button className="link" onClick={() => setConnecting(true)}>
              {recording ? 'Connect a live model' : 'Change model'}
            </button>
          )}
          <button className="link" onClick={() => setAbout(true)}>
            How it works
          </button>
          <a href="https://github.com/Jeonsubb/dryrun" target="_blank" rel="noreferrer">
            Code
          </a>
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
      {about && <About meta={state.meta} onClose={() => setAbout(false)} />}
      {connecting && <ModelDialog api={api} onClose={() => setConnecting(false)} />}
    </>
  );
}
