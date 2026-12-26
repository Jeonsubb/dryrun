import { advance, createWorld, forkWorld, pagingAlerts, type World } from '../src/world/world.js';
import { injectFault } from '../src/world/faults.js';
import { harnessDeps, newRunId, type HarnessOptions } from '../src/runtime/harness.js';
import { superviseRun, type RunOutcome } from '../src/runtime/orchestrator.js';
import type { JournalEvent, JournalStore } from '../src/runtime/journal.js';
import type { ChaosState } from '../src/runtime/context.js';

const warm = createWorld(11, 700);

export function healthyWorld(): World {
  return forkWorld(warm);
}

/** A world in which `faultId` has been injected and has just paged. */
export function brokenWorld(faultId: string, prepare?: (w: World) => void): World {
  const w = healthyWorld();
  injectFault(w, faultId);
  prepare?.(w);
  for (let i = 0; i < 600 && pagingAlerts(w).length === 0; i++) advance(w, 1);
  if (pagingAlerts(w).length === 0) throw new Error(`${faultId} never paged`);
  return w;
}

export async function runOn(
  world: World,
  options: Partial<HarnessOptions> & { arm?: (c: ChaosState) => void } = {},
): Promise<{ outcome: RunOutcome; events: JournalEvent[]; world: World; journal: JournalStore }> {
  const { arm, ...rest } = options;
  const deps = harnessDeps({ world, ...rest });
  arm?.(deps.chaos);
  const runId = newRunId('test');
  deps.journal.createRun({ id: runId, sessionId: 'test', createdAt: Date.now(), status: 'running', meta: {} });
  const outcome = await superviseRun(runId, deps);
  return { outcome, events: deps.journal.read(runId), world, journal: deps.journal };
}

export const ofType = (events: JournalEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, unknown>);
