import { useEffect, useRef } from 'react';
import type { Meta } from './types';

const STEPS: [string, string][] = [
  ['Read', 'Triage reads the alerts and sends up to five specialists: logs, metrics, changes, datastores, dependencies. Each has its own tools and has to cite the evidence it saw. Made-up evidence is dropped.'],
  ['Propose', 'A commander names the likely cause and proposes several plans made of typed actions. It cannot touch production.'],
  ['Rehearse', 'Every plan runs on its own copy of production for eight simulated minutes, next to a copy where nothing is done. This part is plain code, no model. It combines steps when no single one is enough and drops steps that are not needed. A plan that works is run again on copies whose traffic and speed are wrong on purpose. When no agent has the right idea, every other step in the catalog is tried too, and what that finds needs your approval.'],
  ['Decide', 'A policy in code looks at the risk of the actions and at what the rehearsal measured. Plans that lose orders are refused no matter who proposed them. Risky ones go to you.'],
  ['Apply and check', 'The change is applied once, even if the agent crashes in between. Production is then compared with the prediction, and the change is taken back when it does not hold.'],
  ['Remember', 'A fix that held becomes a runbook. The next incident with the same symptoms skips the investigation and goes straight to rehearsal.'],
  ['Show the work', 'Every step is written down, with the state of the store at each rehearsal. So anybody can run the rehearsals again later and see whether the record tells the truth.'],
];

export function About({ meta, onClose }: { meta: Meta | null; onClose: () => void }) {
  const recording = meta?.recording;
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    // The first thing that can take the focus is the button at the end, and the browser scrolls to it.
    ref.current?.scrollTo(0, 0);
  }, []);
  return (
    <dialog ref={ref} className="about" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current?.close()}>
      <div>
        <h2>How it works</h2>
        <p>
          AI agents are good at suggesting a fix and bad at knowing whether it will hold. Dryrun does not ask them to know. It tries the suggestions on copies of production and lets the
          measurements pick.
        </p>
        <ol>
          {STEPS.map(([t, d]) => (
            <li key={t}>
              <b>{t}</b>
              <span>{d}</span>
            </li>
          ))}
        </ol>
        <h2>What is real and what is not</h2>
        {meta?.inBrowser && (
          <p>
            This page has no server behind it. The program from the repository runs in this tab, with the same code that runs in Node: storefront, agents, rehearsals, policy and journal. Nothing you do
            here is sent anywhere.
          </p>
        )}
        {recording && (
          <p>
            The answers of the model are recorded. {recording.model}, a small open model, gave them on {recording.machine} when it was shown exactly these prompts. Only the answers are recorded, and
            they are played back faster than they came. Tools, rehearsals, policy, changes and checks run now, in front of you. For what you break yourself there is no recording: a rule planner fills
            in, or a model you connect.
          </p>
        )}
        <p>
          The agents, the tool layer, the journal, the rehearsal engine and the policy are the real thing. The storefront is a simulator: a small model of five services, a database, a queue and two
          payment providers, written for this demo because it can be copied in a millisecond and broken by strangers. A real system needs a staging copy, a database branch or replayed traffic in its
          place, and those copies are less exact. That is why every change is checked again in production, and why there is a scenario where the rehearsal is wrong.
        </p>
        <p>
          The repository also has a version without a simulator: a small shop with a real database, real requests, and one real process per plan. Run it with <code>npm run live</code>.
        </p>
        <h2>Try it with your own agent</h2>
        <p>
          {meta?.inBrowser ? (
            <>
              Start Dryrun as a server (<code>npm start</code>) and point any MCP client at <code>http://localhost:8787/mcp</code>.
            </>
          ) : (
            <>
              Point any MCP client at <code>{window.location.origin}/mcp</code>.
            </>
          )}{' '}
          Your agent gets its own broken storefront, the same read tools, the rehearsal and the policy gate. It can propose anything. It
          cannot skip the rehearsal, and it cannot approve its own risky plans: those wait for you in the console link it gets.
        </p>
        <button className="primary" onClick={() => ref.current?.close()}>
          Back to the storefront
        </button>
      </div>
    </dialog>
  );
}
