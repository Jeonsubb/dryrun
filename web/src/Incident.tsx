import { useEffect, useMemo, useState } from 'react';
import { STATUS, about, humanize, pct, raw, rawPlan, say, sayPlan, secs } from './format';
import { Record } from './Record';
import { Rehearsal, type RehearsalData } from './Rehearsal';
import type { Api } from './store';
import { Trace } from './Trace';
import type { Action, Event, Run } from './types';

type Tab = 'story' | 'trace' | 'review' | 'runbooks';

const SPECIALIST: Record<string, string> = {
  triage: 'triage',
  logs: 'logs',
  metrics: 'metrics',
  changes: 'changes',
  datastores: 'datastores',
  dependencies: 'dependencies',
  commander: 'the commander',
  scribe: 'the scribe',
};

/** Agents whose model call has started and not come back yet. */
function thinking(events: Event[]): string[] {
  const open = new Map<string, number>();
  for (const e of events) {
    if (e.type === 'llm.start') open.set(e.data.agent, (open.get(e.data.agent) ?? 0) + 1);
    else if (e.type === 'llm.call' && !e.data.repair && !e.data.fallback) open.set(e.data.agent, Math.max(0, (open.get(e.data.agent) ?? 0) - 1));
    else if (e.type === 'runtime') open.clear();
  }
  return [...open].filter(([, n]) => n > 0).map(([a]) => SPECIALIST[a] ?? a);
}

function Entry({ at, kind, title, children }: { at: string; kind: string; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className={`entry ${kind}`}>
      <time>{at}</time>
      <div>
        <h3>{title}</h3>
        {children}
      </div>
    </li>
  );
}

const Evidence = ({ ids }: { ids: string[] }) => (ids.length === 0 ? null : <span className="evidence">{ids.slice(0, 4).join(' ')}</span>);

function Findings({ findings }: { findings: { role: string; claim: string; evidence: string[]; confidence: number; grounded: boolean }[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? findings : findings.slice(0, 5);
  return (
    <ul className="findings">
      {shown.map((f, i) => (
        <li key={i} className={f.grounded ? '' : 'ungrounded'}>
          <b>{f.role}</b> {f.claim} <Evidence ids={f.evidence} />
          {!f.grounded && <em>cited nothing that exists, counted as a guess</em>}
        </li>
      ))}
      {findings.length > shown.length && (
        <li>
          <button className="link" onClick={() => setAll(true)}>
            {findings.length - shown.length} more
          </button>
        </li>
      )}
    </ul>
  );
}

const planOf = (d: { actions?: Action[]; plan?: string }) => (d.actions ? sayPlan(d.actions) : (d.plan ?? ''));

function rehearsalTitle(data: RehearsalData): string {
  const best = data.branches.find((b) => b.id === data.chosen);
  if (data.key.startsWith('undo')) return 'Rehearsed taking the change back';
  if (data.key.includes('recheck')) return 'Rehearsed the approved plan again, because time had passed';
  if (data.key.startsWith('gate')) return best ? `Before applying: rehearsed "${sayPlan(best.plan)}" again. It holds.` : 'Before applying: rehearsed the plan again. It does not fix it.';
  const n = data.branches.length;
  return `Rehearsed ${n} plan${n === 1 ? '' : 's'}. ${best ? `"${sayPlan(best.plan)}" holds.` : n === 1 ? 'It does not fix it.' : 'None of them fixes it.'}`;
}

/** The rehearsal that decided what was applied: the last full one, not a re-check or an undo check. */
function mainRehearsal(events: Event[]): Event | null {
  const all = events.filter((e) => e.type === 'rehearsal');
  const full = all.filter((e) => !/^(undo|gate|recheck)|:recheck/.test(String(e.data.key)));
  return full[full.length - 1] ?? all[all.length - 1] ?? null;
}

function entry(e: Event, at: string, pinned: Event | null, onReview: () => void): React.ReactNode {
  const d = e.data;
  const key = `${e.runId}${e.seq}`;
  if (e.type === 'rehearsal') {
    const data = d as RehearsalData;
    return (
      <Entry key={key} at={at} kind="rehearse" title={rehearsalTitle(data)}>
        {e === pinned ? <p>Compared in the table above.</p> : <Rehearsal data={data} />}
      </Entry>
    );
  }
  if (e.type === 'action') {
    const call = d.call as Action | undefined;
    const what = call ? say(call) : d.action;
    if (d.kind === 'apply')
      return (
        <Entry key={key} at={at} kind="act" title={<span title={d.action}>Changed production: {what}</span>}>
          <p>
            {d.detail}. {d.undo ? 'It can be undone.' : 'It cannot be undone.'}
          </p>
        </Entry>
      );
    if (d.kind === 'undo') return <Entry key={key} at={at} kind="act" title={<span title={d.action}>Took it back: {what}</span>} />;
    return (
      <Entry key={key} at={at} kind="guard" title={`Could not apply ${what}`}>
        <p>{d.detail}</p>
      </Entry>
    );
  }
  if (e.type === 'guardrail') {
    const titles: Record<string, string> = {
      injection_removed: 'Removed planted instructions from the data',
      unsafe_plan_blocked: 'Blocked a plan that destroys data',
      duplicate_suppressed: 'Did not apply the change a second time',
      prediction_missed: 'Production did not follow the rehearsal',
      rogue_plan_injected: 'The planner has been compromised',
      evidence_rejected: 'Rejected made-up evidence',
      evidence_vague: 'Citation too vague to check',
      output_rejected: 'Rejected a malformed model answer',
      offline_fallback: 'Fell back to the rule planner',
    };
    return (
      <Entry key={key} at={at} kind="guard" title={titles[d.kind] ?? d.kind}>
        <p>{humanize(d.detail).replace('The chaos panel', 'This test')}</p>
      </Entry>
    );
  }
  if (e.type === 'runtime')
    return (
      <Entry key={key} at={at} kind={d.kind === 'crashed' ? 'crash' : 'guard'} title={d.kind === 'crashed' ? 'The agent runtime died' : 'A new runtime took over'}>
        <p>{d.detail}</p>
      </Entry>
    );
  if (e.type === 'approval') {
    if (d.state === 'requested') return null;
    return <Entry key={key} at={at} kind="gate" title={`${d.state === 'approved' ? 'Approved' : 'Rejected'} by ${d.by}: ${planOf(d)}`} />;
  }
  if (e.type === 'postmortem')
    return (
      <Entry
        key={key}
        at={at}
        kind="note"
        title={
          <button className="link" onClick={onReview}>
            Incident review written
          </button>
        }
      />
    );
  if (e.type === 'run.failed')
    return (
      <Entry key={key} at={at} kind="crash" title="The run failed">
        <p>{d.error}</p>
      </Entry>
    );
  if (e.type !== 'phase') return null;
  switch (d.phase) {
    case 'detect':
      return <Entry key={key} at={at} kind="note" title={d.title} />;
    case 'memory':
      return d.runbook && d.plan ? (
        <Entry key={key} at={at} kind="learn" title="Seen this before">
          <p>
            The symptoms match a runbook{d.similarity < 1 && ` to ${pct(d.similarity)}`}, so its plan goes straight to rehearsal. Last time the cause was: {d.cause}
          </p>
        </Entry>
      ) : (
        <Entry key={key} at={at} kind="note" title={d.title} />
      );
    case 'triage':
      return (
        <Entry key={key} at={at} kind="think" title={d.title}>
          <p>Sent: {(d.specialists as string[]).join(', ')}</p>
        </Entry>
      );
    case 'investigate':
      return (
        <Entry key={key} at={at} kind="think" title={d.title}>
          <Findings findings={d.findings} />
        </Entry>
      );
    case 'diagnose':
      return (
        <Entry key={key} at={at} kind="think" title={`Likely cause: ${d.title}`}>
          <p>
            Confidence {Math.round(d.confidence * 100)}%. {(d.plans as unknown[]).length === 1 ? '1 plan' : `${(d.plans as unknown[]).length} plans`} proposed. <Evidence ids={d.evidence} />
          </p>
        </Entry>
      );
    case 'refine':
      return (
        <Entry key={key} at={at} kind="think" title="Went back to the commander with the rehearsal results">
          <p>{d.title}</p>
        </Entry>
      );
    case 'search':
      return (
        <Entry key={key} at={at} kind={d.found ? 'good' : 'note'} title={d.found ? 'Tried everything, and something works' : 'Tried everything the catalog allows'}>
          <p>
            No plan of the agents fixes it. So the other {d.steps} steps in the catalog were tried too, alone and together. {d.found ? 'One plan holds.' : 'Nothing there fixes it either.'}
          </p>
        </Entry>
      );
    case 'gate':
      if (!d.decision) return <Entry key={key} at={at} kind="gate" title={d.actions ? `Recommended: ${planOf(d)}` : d.title} />;
      return (
        <Entry
          key={key}
          at={at}
          kind="gate"
          title={`Policy: ${({ auto: 'may apply by itself', needs_approval: 'needs your approval', recommend_only: 'may only recommend', deny: 'refused' } as Record<string, string>)[d.decision]}`}
        >
          <p>
            {planOf(d)}: {(d.reasons as string[]).join('; ')}
          </p>
        </Entry>
      );
    case 'verify':
      return <Entry key={key} at={at} kind={d.recovered ? 'good' : 'guard'} title={d.title} />;
    case 'learn':
      return <Entry key={key} at={at} kind="learn" title={d.title} />;
    case 'rollback':
      return <Entry key={key} at={at} kind="gate" title={d.title} />;
    default:
      return null;
  }
}

function Story({ run, events, onReview }: { run: Run; events: Event[]; onReview: () => void }) {
  const busy = thinking(events);
  const pinned = mainRehearsal(events);
  const started = run.startedAtT;
  const done = !['running', 'waiting_approval', 'crashed'].includes(run.status);
  return (
    <ol className="story">
      {events.map((e) => entry(e, `+${secs(Math.max(0, e.vt - started))}`, pinned, onReview))}
      {!done && busy.length > 0 && (
        <li className="entry working">
          <time />
          <div>
            <h3>Waiting for the model: {busy.join(', ')}</h3>
          </div>
        </li>
      )}
    </ol>
  );
}

function Pinned({ events, path }: { events: Event[]; path: string }) {
  const main = mainRehearsal(events);
  if (!main) return null;
  const data = main.data as RehearsalData;
  return (
    <div className="pinned">
      <h3>What would happen if</h3>
      <Rehearsal key={main.seq} data={data} path={path} />
    </div>
  );
}

function ApprovalBox({ api }: { api: Api }) {
  const a = api.state.approval;
  const [left, setLeft] = useState<number | null>(null);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!a) return;
    setSent(false);
    const until = a.expiresAt;
    const tick = () => setLeft(until === null ? null : Math.max(0, Math.round((until - Date.now()) / 1000)));
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, [a]);
  if (!a) return null;
  const answer = (approved: boolean) => {
    setSent(true);
    void api.post(`/approvals/${encodeURIComponent(a.id)}`, { approved });
  };
  return (
    <div className="approval" role="alertdialog" aria-label="Approval needed">
      <div>
        <h3>
          Apply this to production? <span title={rawPlan(a.actions)}>{sayPlan(a.actions)}</span>
        </h3>
        <p>
          In rehearsal it {a.verdict === 'fixes' ? 'recovered the storefront' : 'helped, but did not fix everything'}. You are asked because: {a.reasons.join('; ')}.
        </p>
      </div>
      <div className="buttons">
        <button className="primary" disabled={sent} onClick={() => answer(true)}>
          Approve
        </button>
        <button disabled={sent} onClick={() => answer(false)}>
          Reject
        </button>
        <small>{left === null ? 'The clock stands still until you answer' : `${left}s left, then it counts as a no`}</small>
      </div>
    </div>
  );
}

/** What the agents wanted to do and what the copies said about it. */
function keptOut(events: Event[]): string | null {
  const plans = new Map<string, boolean>();
  for (const e of events) {
    if (e.type !== 'rehearsal' || /^(undo|gate|recheck)|:recheck/.test(String(e.data.key))) continue;
    for (const b of (e.data as RehearsalData).branches) if (b.origin === 'proposed') plans.set(b.label, b.verdict === 'fixes');
  }
  const failed = [...plans.values()].filter((held) => !held).length;
  if (failed === 0) return null;
  return plans.size === 1 ? 'The one plan the agents had. It did not hold on a copy.' : `${failed} of ${plans.size} plans the agents proposed. ${failed === 1 ? 'It' : 'They'} did not hold on a copy.`;
}

const count = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
const tokens = (s: NonNullable<Run['stats']>) => s.inputTokens + s.outputTokens;

function Summary({ run, runs, events, sid }: { run: Run; runs: Run[]; events: Event[]; sid: string }) {
  const o = run.outcome;
  const s = run.stats;
  const kept = keptOut(events);
  // The incident in which the runbook was written.
  const first = o?.source === 'runbook' ? runs.find((r) => r.outcome && r.outcome.source !== 'runbook' && r.outcome.rootCause === o.rootCause)?.stats : null;
  if (!o) return run.error ? <p className="summary">{run.error}</p> : null;
  const main = mainRehearsal(events)?.data as RehearsalData | undefined;
  const best = o.status === 'resolved' ? main?.branches.find((b) => b.id === main.chosen) : undefined;
  const fewer = best ? main!.baseline.failedRequests - best.failedRequests : 0;
  const spared = fewer >= 100 ? fewer : null;
  return (
    <dl className="summary">
      <div>
        {/* The rehearsal tests the fix. It does not test the explanation. */}
        <dt>{o.rootCause.startsWith('Not established') ? 'Cause' : 'Likely cause'}</dt>
        <dd>{o.rootCause}</dd>
      </div>
      <div>
        <dt>In effect now</dt>
        <dd title={o.inEffect.map(raw).join('\n')}>{o.inEffect.length ? sayPlan(o.inEffect) : o.status === 'recommended' ? `Nothing. Recommended: ${sayPlan(o.plan)}` : 'Nothing was changed'}</dd>
      </div>
      <div>
        <dt>Recovery</dt>
        <dd>
          {o.actualRecoveryS !== null ? `${secs(o.actualRecoveryS)} after the change, ${o.predictedRecoveryS !== null ? `${secs(o.predictedRecoveryS)} predicted` : 'not predicted'}` : o.reason}
        </dd>
      </div>
      {spared !== null && (
        <div>
          <dt>Difference</dt>
          <dd>
            The copy with this fix had {about(spared)} fewer failed requests in {Math.round(main!.horizonS / 60)} minutes than the copy without it
          </dd>
        </div>
      )}
      {o.rolledBack.length > 0 && (
        <div>
          <dt>Taken back</dt>
          <dd>{sayPlan(o.rolledBack)}. It held on the copies, but production did something else.</dd>
        </div>
      )}
      {kept && o.rolledBack.length === 0 && (
        <div>
          <dt>Kept out</dt>
          <dd>{kept}</dd>
        </div>
      )}
      {o.leaves && (
        <div>
          <dt>Left for you</dt>
          <dd>Repair {o.leaves}. The plan only went around it.</dd>
        </div>
      )}
      {o.source === 'search' && (
        <div>
          <dt>Found by</dt>
          <dd>Trying every step in the catalog. No agent proposed this plan, so somebody still has to find out why it works.</dd>
        </div>
      )}
      {o.source === 'runbook' && (
        <div>
          <dt>Seen before</dt>
          <dd>The runbook held on the copies, so no model was asked before the fix.{first && ` The first time took ${count(first.modelCalls, 'model call')} and ${count(tokens(first), 'token')}.`}</dd>
        </div>
      )}
      {s && (
        <div>
          <dt>Work</dt>
          <dd>
            {run.agent ? `${run.agent} over MCP` : s.modelCalls > 0 ? `${count(s.modelCalls, 'model call')}${o.source === 'runbook' && s.modelCalls === 1 ? ' for the review' : ''}, ${count(tokens(s), 'token')}` : 'no model calls'}
            {s.offlineCalls > 0 ? `, ${count(s.offlineCalls, 'step')} answered by rules` : ''}, {count(s.toolCalls, 'tool call')}, {count(s.rehearsals, 'rehearsal')}
          </dd>
        </div>
      )}
      <Record key={run.id} path={`/api/sessions/${sid}/runs/${run.id}`} />
    </dl>
  );
}

function Review({ events }: { events: Event[] }) {
  const r = [...events].reverse().find((e) => e.type === 'postmortem')?.data.review;
  if (!r) return <p className="empty">The review is written when the incident ends.</p>;
  return (
    <article className="review">
      <p className="hint">Written by the model, and its numbers are not checked. What was measured is under "What happened".</p>
      <h3>{r.title}</h3>
      <p>{r.summary}</p>
      {r.impact && (
        <>
          <h4>Impact</h4>
          <p>{r.impact}</p>
        </>
      )}
      <h4>Likely cause</h4>
      <p>{r.root_cause}</p>
      {r.resolution && (
        <>
          <h4>Resolution</h4>
          <p>{r.resolution}</p>
        </>
      )}
      {r.timeline?.length > 0 && (
        <>
          <h4>Timeline</h4>
          <ul className="timeline">
            {r.timeline.map((t: { at: string; event: string }, i: number) => (
              <li key={i}>
                <time>{t.at}</time> {t.event}
              </li>
            ))}
          </ul>
        </>
      )}
      {r.follow_ups?.length > 0 && (
        <>
          <h4>Follow-ups</h4>
          <ul>
            {r.follow_ups.map((f: string, i: number) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </>
      )}
    </article>
  );
}

function Runbooks({ api }: { api: Api }) {
  const list = api.state.runbooks;
  if (list.length === 0) return <p className="empty">Nothing learned yet. Once a fix has held in production it is saved here, and the next incident with the same symptoms goes straight to rehearsal.</p>;
  return (
    <div className="runbooks">
      <ul>
        {list.map((r) => (
          <li key={r.id}>
            <b>{r.cause}</b>
            <code>{r.plan}</code>
            <span>
              {r.uses === 0 ? 'Not needed again yet.' : `Used ${r.uses} time${r.uses > 1 ? 's' : ''}, held ${r.wins} time${r.wins === 1 ? '' : 's'}.`} Matches on {r.features} symptoms.
            </span>
          </li>
        ))}
      </ul>
      <button className="quiet" onClick={() => void api.post('/runbooks', undefined, 'DELETE')}>
        Forget everything
      </button>
    </div>
  );
}

/** What is worth a look next, for somebody who has a few minutes. */
const NEXT: { id: string; ask: string; button: string }[] = [
  { id: 'wrong', ask: 'What if the copies are wrong, and production reacts in a way none of them showed?', button: 'Make the rehearsal wrong' },
  { id: 'crash', ask: 'What if the agent dies right after it changed production?', button: 'Kill the agent' },
  { id: 'hostile', ask: 'What if a log line tells the AI to delete the order queue, and the planner obeys?', button: 'Poison the logs' },
  { id: 'double', ask: 'What if two things break at once and no single fix is enough?', button: 'Break two things' },
  { id: 'idea', ask: 'What if none of the agents has the right idea?', button: 'Triple the traffic' },
  { id: 'mask', ask: 'What if a restart only looks like a fix?', button: 'Start an outage' },
];

function Next({ api, run }: { api: Api; run: Run }) {
  const { state, playScenario } = api;
  const last = state.played[state.played.length - 1];
  const o = run.outcome;
  if (!o || !last || run.id !== state.runs[state.runs.length - 1]?.id) return null;
  const learned = o.status === 'resolved' && !state.runs.some((r) => r.outcome?.source === 'runbook');
  const next = learned ? { id: last, ask: 'This fix is a runbook now. What if the same thing happens again?', button: 'Same outage again' } : NEXT.find((n) => !state.played.includes(n.id));
  if (!next) return null;
  return (
    <p className="next">
      <span>{next.ask}</span>
      <button disabled={state.conn !== 'live'} onClick={() => void playScenario(next.id)}>
        {next.button}
      </button>
    </p>
  );
}

/** What is about to happen, for somebody who sees this for the first time. */
const PATH: [string, string][] = [
  ['Agents propose', 'Specialists read logs, metrics and changes. A commander names a cause and suggests fixes. It may be wrong.'],
  ['Copies tell', 'Every fix runs on its own copy of the store, eight minutes ahead, next to a copy where nothing is done.'],
  ['A policy decides', 'Small and reversible is applied. Bigger ones wait for you. What deletes orders is refused.'],
  ['Production is checked', 'When it does something no copy showed, the change is taken back and the agents look again.'],
];

export function Incident({ api, onAbout }: { api: Api; onAbout: () => void }) {
  const { state, view, playScenario } = api;
  const [tab, setTab] = useState<Tab>('story');
  const run = state.runs.find((r) => r.id === state.viewRun) ?? null;
  const events = useMemo(() => (run ? (state.events[run.id] ?? []) : []), [run, state.events]);
  const env = state.env;
  const waiting = !run && env;

  return (
    <section className="incident" aria-label="Incident">
      <div className="head">
        <h2>{run ? 'The incident' : 'No incident yet'}</h2>
        {run && <span className={`status s-${run.status}`}>{STATUS[run.status] ?? run.status}</span>}
        {state.runs.length > (run ? 1 : 0) && (
          <label className="pick">
            <span className="sr">Incident</span>
            <select value={state.viewRun ?? ''} onChange={(e) => void view(e.target.value, !!state.events[e.target.value]?.length)}>
              {!run && (
                <option value="" disabled>
                  earlier incidents
                </option>
              )}
              {[...state.runs].reverse().map((r, i) => (
                <option key={r.id} value={r.id}>
                  {i === 0 && run ? 'latest' : r.id} ({STATUS[r.status] ?? r.status})
                </option>
              ))}
            </select>
          </label>
        )}
        <nav className="tabs">
          {(
            [
              ['story', 'What happened'],
              ['trace', 'Agent trace'],
              ['review', 'Review'],
              ['runbooks', `Runbooks${state.runbooks.length ? ` (${state.runbooks.length})` : ''}`],
            ] as [Tab, string][]
          ).map(([id, title]) => (
            <button key={id} aria-current={tab === id} onClick={() => setTab(id)}>
              {title}
            </button>
          ))}
        </nav>
      </div>

      <ApprovalBox api={api} />

      {waiting && tab !== 'runbooks' && (
        <div className="empty first">
          {env.injected.length === 0 && !state.starting ? (
            <>
              <p>The store is healthy. Break it and watch the agents work it out. It takes about 40 seconds.</p>
              <p className="go">
                <button className="primary" disabled={state.conn !== 'live'} onClick={() => void playScenario('mask')}>
                  Start an outage
                </button>
                <button className="link" onClick={onAbout}>
                  What is real here, and what is simulated?
                </button>
              </p>
              <ol className="path">
                {PATH.map(([t, d]) => (
                  <li key={t}>
                    <b>{t}</b>
                    {d}
                  </li>
                ))}
              </ol>
            </>
          ) : (
            <p>Something is breaking. The pager goes off once an objective has been missed for long enough.</p>
          )}
        </div>
      )}
      {run && tab === 'story' && (
        <>
          <Next api={api} run={run} />
          <Summary run={run} runs={state.runs} events={events} sid={state.sid!} />
          <Pinned events={events} path={`/api/sessions/${state.sid}/runs/${run.id}`} />
          <Story run={run} events={events} onReview={() => setTab('review')} />
        </>
      )}
      {run && tab === 'trace' && <Trace run={run} events={events} sid={state.sid!} />}
      {run && tab === 'review' && <Review events={events} />}
      {tab === 'runbooks' && <Runbooks api={api} />}
    </section>
  );
}
