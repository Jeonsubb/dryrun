/**
 * Checks the record of an incident (runtime/record.ts) from the file alone.
 *
 *   npm run check -- dryrun-record-run_abc.json
 *
 * Use the version of Dryrun that wrote the record: a rehearsal is only the same when the
 * simulator is.
 */
import { readFileSync } from 'node:fs';
import { checkRecord, type IncidentRecord } from './runtime/record.js';
import { planLabel } from './runtime/agents.js';

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run check -- <record.json>');
  process.exit(2);
}
const c = checkRecord(JSON.parse(readFileSync(file, 'utf8')) as IncidentRecord);
const line = (ok: boolean, what: string, text: string) => console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what.padEnd(11)} ${text}`);

line(c.brokenAt === null, 'hashes', c.brokenAt === null ? `${c.entries} entries, none was changed. Last hash: ${c.head}` : `entry ${c.brokenAt} was changed, or something before it was taken out`);
if (c.differ.length === 0) line(true, 'rehearsals', `${c.rehearsals} run again, all with the same result`);
for (const d of c.differ) line(false, 'rehearsals', `${d.key}: ${planLabel(d.plan)}: the record says "${d.recorded?.verdict ?? '?'}", run again it is "${d.again?.verdict ?? '?'}"`);
if (c.changes.length === 0) line(true, 'changes', 'production was not changed');
for (const x of c.changes) line(!x.problem, 'changes', `${x.what}: ${x.problem ?? (x.by ? `approved by ${x.by}` : 'allowed by the policy')}`);
process.exit(c.ok ? 0 : 1);
