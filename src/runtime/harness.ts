/**
 * Wiring for runs that do not go through the HTTP server: the evaluation
 * harness and the tests. Time is manual here, so a run takes milliseconds.
 */
import { advance, type World } from '../world/world.js';
import { newChaos, type ApprovalBroker, type ApprovalRequest, type ChaosState, type Clock, type RunDeps } from './context.js';
import { MemoryJournal, type JournalStore } from './journal.js';
import { LlmRouter } from './llm/router.js';
import type { LlmProvider } from './llm/types.js';
import { RunbookMemory } from './memory.js';
import { offlinePlanner } from './offline.js';
import type { Mode } from './policy.js';

/** Virtual time that only moves when somebody asks it to. */
export class ManualClock implements Clock {
  private carry = 0;
  /** `scale` converts real thinking seconds into billed ones, for models running on slow hardware. */
  constructor(
    private readonly world: () => World,
    private readonly scale = 1,
  ) {}
  now(): number {
    return this.world().t;
  }
  async pass(seconds: number): Promise<void> {
    advance(this.world(), Math.max(0, Math.round(seconds)));
  }
  /** Thinking time is real; here it is billed to the environment in whole seconds. */
  async charge(seconds: number): Promise<void> {
    this.carry += Math.max(0, seconds * this.scale);
    const whole = Math.floor(this.carry);
    if (whole > 0) {
      this.carry -= whole;
      advance(this.world(), whole);
    }
  }
  async delay(): Promise<void> {}
}

export function autoApprover(decide: (req: ApprovalRequest) => boolean = () => true, log?: ApprovalRequest[]): ApprovalBroker {
  return {
    async request(req) {
      log?.push(req);
      return { approved: decide(req), by: 'auto-approver' };
    },
  };
}

export interface HarnessOptions {
  world: World;
  mode?: Mode;
  providers?: LlmProvider[];
  journal?: JournalStore;
  chaos?: ChaosState;
  approvals?: ApprovalBroker;
  scope?: string;
  offlineOnly?: boolean;
  router?: LlmRouter;
  billScale?: number;
  search?: boolean;
}

export function harnessDeps(o: HarnessOptions): RunDeps & { journal: JournalStore; chaos: ChaosState } {
  const journal = o.journal ?? new MemoryJournal();
  const chaos = o.chaos ?? newChaos();
  const clock = new ManualClock(() => o.world, o.billScale);
  const router =
    o.router ??
    new LlmRouter({
      providers: o.providers ?? [],
      offline: offlinePlanner,
      // Backoff waits are real time; they would only slow a manual-clock run down.
      sleep: async () => {},
    });
  return {
    journal,
    world: () => o.world,
    clock,
    router,
    chaos,
    approvals: o.approvals ?? autoApprover(),
    memory: new RunbookMemory(journal, o.scope ?? 'default'),
    mode: () => o.mode ?? 'autonomous',
    offlineOnly: o.offlineOnly,
    search: o.search,
  };
}

let runSeq = 0;
export function newRunId(prefix = 'run'): string {
  runSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${runSeq.toString(36)}`;
}
