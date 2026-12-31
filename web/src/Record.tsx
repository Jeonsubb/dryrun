import { useState } from 'react';
import type { RecordCheck } from '../../src/runtime/record';
import { sayPlan, secs } from './format';
import { transport } from './transport';

type Said = RecordCheck['differ'][number]['again'];

function held(v: Said): string {
  if (!v) return 'has no result';
  if (v.verdict === 'fixes') return `recovers in ${secs(v.timeToRecoverS ?? 0)}`;
  if (v.verdict === 'relapses') return `breaks again after ${secs(v.relapseAtS ?? 0)}`;
  if (v.verdict === 'improves') return 'helps, but does not fix it';
  if (v.verdict === 'worsens') return 'makes it worse';
  return v.verdict === 'unsafe' ? 'deletes orders' : 'has no effect';
}

const times = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Result({ c, forged }: { c: RecordCheck; forged: boolean }) {
  const lie = c.differ[0];
  if (forged && lie)
    return (
      <p>
        <b>Forgery found.</b> This copy claims that "{sayPlan(lie.plan)}" {held(lie.recorded)}, and all {c.entries} hashes fit. But when the rehearsal is run again, the plan {held(lie.again)}.
      </p>
    );
  if (!c.ok)
    return (
      <p>
        <b>It does not check out.</b> {c.brokenAt !== null && `Entry ${c.brokenAt} was changed. `}
        {c.differ.length > 0 && `${times(c.differ.length, 'rehearsal gives', 'rehearsals give')} another result. `}
        {c.changes.filter((x) => x.problem).map((x) => `${x.what}: ${x.problem}. `)}
      </p>
    );
  const person = c.changes.find((x) => x.allowedBy === 'person');
  return (
    <p>
      <b>It checks out.</b> None of the {c.entries} entries was changed. {times(c.rehearsals, 'rehearsal was', 'rehearsals were')} run again and came out the same.{' '}
      {c.changes.length === 0 ? 'Production was not changed.' : `${times(c.changes.length, 'change', 'changes')} to production, allowed by ${person ? person.by : 'the policy'}.`}
    </p>
  );
}

/** Lets a visitor check the record of an incident, and see the check catch a forged one. */
export function Record({ path }: { path: string }) {
  const [shown, setShown] = useState<{ c: RecordCheck; forged: boolean } | string | null>(null);
  const [busy, setBusy] = useState(false);

  const check = async (forged: boolean) => {
    setBusy(true);
    const { status, data } = await transport.send('GET', `${path}/check${forged ? '?forged=1' : ''}`);
    setBusy(false);
    setShown(status === 200 ? { c: data as RecordCheck, forged } : ((data as { error?: string })?.error ?? 'The check did not run.'));
  };

  return (
    <div className="record">
      <dt>Record</dt>
      <dd aria-live="polite">
        {shown === null ? <p>Every step was written down, with the state of the store at each rehearsal, so all of it can be checked later.</p> : typeof shown === 'string' ? <p>{shown}</p> : <Result {...shown} />}
        <p>
          <button className="link" disabled={busy} onClick={() => void check(false)}>
            {shown === null ? 'Check the record' : 'Check it again'}
          </button>
          <button className="link" disabled={busy} onClick={() => void check(true)}>
            Check a forged copy
          </button>
        </p>
      </dd>
    </div>
  );
}
