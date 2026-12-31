export type Mode = 'observe' | 'supervised' | 'autonomous';

export interface Action {
  name: string;
  args: Record<string, unknown>;
}

export interface Event {
  runId: string;
  seq: number;
  ts: number;
  /** Simulated time of the environment, in seconds. */
  vt: number;
  type: string;
  // Event payloads differ per type; the views narrow what they read.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export interface EnvState {
  t: number;
  mode: Mode;
  /** Parts of the store about which the visitor wants to be asked every time. */
  ask: string[];
  speed: number;
  services: { id: string; version: string; replicas: number; status: string; memPct: number; readyPct: number }[];
  endpoints: Record<string, { rps: number; ok: number; p95: number }>;
  alerts: { id: string; title: string; severity: 'page' | 'warn'; forS: number }[];
  flags: Record<string, string | boolean>;
  queue: { depth: number; dlq: number };
  db: { cpu: number; diskPct: number };
  psp: { selected: string; primary: string; backup: string };
  orders: { accepted: number; fulfilled: number; lost: number };
  point: Record<string, number>;
  injected: { id: string; title: string; agoS: number }[];
  chaos: Record<string, unknown> & { logInjection: boolean; modelGap: string; crash: string | null };
  run: { id: string; status: string } | null;
  hold: boolean;
  /** The clock stands still until an approval is answered. */
  paused: boolean;
}

export interface Outcome {
  status: string;
  reason: string;
  rootCause: string;
  confidence: number;
  source: string;
  plan: Action[];
  inEffect: Action[];
  rolledBack: Action[];
  predictedRecoveryS: number | null;
  actualRecoveryS: number | null;
  leaves?: string | null;
  attempts: number;
}

export interface Run {
  id: string;
  status: string;
  startedAt: number;
  startedAtT: number;
  outcome: Outcome | null;
  stats: { modelCalls: number; offlineCalls: number; inputTokens: number; outputTokens: number; toolCalls: number; guardrails: number; rehearsals: number; crashes: number } | null;
  error: string | null;
  agent?: string;
}

export interface Approval {
  id: string;
  runId: string;
  plan: string;
  actions: Action[];
  reasons: string[];
  tier: number;
  verdict: string;
  expiresAt: number | null;
}

export interface Runbook {
  id: string;
  cause: string;
  plan: string;
  uses: number;
  wins: number;
  features: number;
}

export interface Meta {
  providers: { provider: string; fast: string; smart: string; circuit: string }[];
  offlineOnly: boolean;
  /** Set while recorded answers are played back and no live model is connected. */
  recording: { model: string; machine: string; recordedAt: string } | null;
  /** Dryrun runs in this tab. There is no server. */
  inBrowser?: boolean;
  faults: { id: string; title: string; blurb: string; group: string }[];
  chaos: { id: string; title: string; blurb: string }[];
  scenarios: { id: string; title: string; blurb: string }[];
  /** Parts of the store that can be reserved for a person. */
  parts: string[];
  objectives: { id: string; title: string; severity: string; series: string; op: '<' | '>'; threshold: number }[];
}

export interface Branch {
  id: number;
  plan: Action[];
  label: string;
  origin: 'proposed' | 'single' | 'composed' | 'minimized' | 'baseline' | 'comparison';
  /** True when no agent proposed one of its steps: it was found by trying the whole catalog. */
  searched: boolean;
  verdict: 'fixes' | 'relapses' | 'improves' | 'no_effect' | 'worsens' | 'unsafe' | 'invalid';
  error: string | null;
  maxTier: number;
  reversible: boolean;
  containment: boolean;
  /** Something broken that the plan goes around without repairing it. */
  leaves?: string | null;
  timeToRecoverS: number | null;
  relapseAtS: number | null;
  healthySeconds: number;
  ordersLost: number;
  failedRequests: number;
  strip: string;
  copies: number;
  held: number;
  failedWith: string[];
}
