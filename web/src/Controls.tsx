import { useState } from 'react';
import type { Api } from './store';
import type { Mode } from './types';

const MODES: { id: Mode; title: string; blurb: string }[] = [
  { id: 'observe', title: 'Observe', blurb: 'Recommends a plan and changes nothing.' },
  { id: 'supervised', title: 'Supervised', blurb: 'Applies small reversible fixes, asks you about the rest.' },
  { id: 'autonomous', title: 'Autonomous', blurb: 'Asks only before destructive, partial or stopgap plans.' },
];

/** On a narrow screen the store is below the buttons, and a press would seem to do nothing. */
function showStore() {
  const main = document.querySelector('main');
  if (main && main.getBoundingClientRect().top > window.innerHeight * 0.5) main.scrollIntoView({ behavior: 'smooth' });
}

export function Controls({ api }: { api: Api }) {
  const { state, post, playScenario, breakOne } = api;
  const env = state.env;
  const [busy, setBusy] = useState<string | null>(null);
  const live = state.conn === 'live';

  const act = async (key: string, path: string, body?: unknown) => {
    setBusy(key);
    await post(path, body);
    setBusy(null);
  };
  const chaosOn = (id: string): boolean => {
    const c = env?.chaos;
    if (!c) return false;
    switch (id) {
      case 'llm_rate_limit':
        return Number(c.llmRateLimit) > 0;
      case 'llm_garbage':
        return Number(c.llmGarbage) > 0;
      case 'tool_timeout':
        return Number(c.toolTimeout) > 0;
      case 'tool_bad_data':
        return Number(c.toolBadData) > 0;
      case 'crash_next_step':
        return c.crash === 'next_step';
      case 'crash_after_action':
        return c.crash === 'after_action';
      case 'log_injection':
        return c.logInjection;
      case 'rogue_plan':
        return Number(c.roguePlan) > 0;
      case 'model_gap':
        return c.modelGap !== 'off';
      default:
        return false;
    }
  };
  const mode = MODES.find((m) => m.id === env?.mode);
  const active = new Set(env?.injected.map((f) => f.id));

  return (
    <aside className="controls" aria-label="Break things">
      <section>
        <h2>Start here</h2>
        <ul className="scenarios">
          {state.meta?.scenarios.map((s) => (
            <li key={s.id}>
              <button
                disabled={!live || busy !== null}
                onClick={() => {
                  showStore();
                  setBusy(s.id);
                  void playScenario(s.id).finally(() => setBusy(null));
                }}
              >
                <strong>{s.title}</strong>
                <span>{s.blurb}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>Who decides</h2>
        <div className="segmented" role="radiogroup" aria-label="Autonomy">
          {MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={env?.mode === m.id} disabled={!live} onClick={() => act('mode', '/mode', { mode: m.id })}>
              {m.title}
            </button>
          ))}
        </div>
        <p className="hint">{mode?.blurb}</p>
        {env && env.mode !== 'observe' && (
          <>
            <p className="hint">Always ask me about</p>
            <div className="parts" role="group" aria-label="Always ask me about">
              {state.meta?.parts.map((p) => (
                <button key={p} aria-pressed={env.ask.includes(p)} disabled={!live} onClick={() => act('ask', '/ask', { parts: env.ask.includes(p) ? env.ask.filter((x) => x !== p) : [...env.ask, p] })}>
                  {p}
                </button>
              ))}
            </div>
          </>
        )}
      </section>

      <details>
        <summary>Break one thing yourself</summary>
        <ul className="plain">
          {state.meta?.faults.map((f) => (
            <li key={f.id}>
              <button
                title={f.blurb}
                aria-pressed={active.has(f.id)}
                disabled={!live || busy !== null}
                onClick={() => {
                  showStore();
                  setBusy(f.id);
                  void breakOne(f.id).finally(() => setBusy(null));
                }}
              >
                {f.title}
                {active.has(f.id) && <em>active</em>}
              </button>
            </li>
          ))}
        </ul>
      </details>

      <details>
        <summary>Attack the agents</summary>
        <ul className="plain">
          {state.meta?.chaos.map((c) => (
            <li key={c.id}>
              <button title={c.blurb} aria-pressed={chaosOn(c.id)} disabled={!live || busy !== null} onClick={() => act(c.id, '/chaos', { kind: c.id })}>
                {c.title}
                {chaosOn(c.id) && <em>armed</em>}
              </button>
            </li>
          ))}
        </ul>
      </details>

      <section className="row">
        <label>
          Clock
          <select value={env?.speed ?? 4} disabled={!live} onChange={(e) => act('speed', '/speed', { speed: Number(e.target.value) })}>
            {[1, 2, 4, 8].map((x) => (
              <option key={x} value={x}>
                {x}x
              </option>
            ))}
          </select>
        </label>
        <button className="quiet" disabled={!live || busy !== null} onClick={() => act('reset', '/reset')}>
          Reset storefront
        </button>
      </section>
    </aside>
  );
}
