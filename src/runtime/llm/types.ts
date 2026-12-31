export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Which task the call is for. The offline planner uses this instead of reading the prompt. */
export type LlmTask = 'triage' | 'investigate' | 'diagnose' | 'refine' | 'postmortem';

export interface LlmRequest {
  agent: string;
  task: LlmTask;
  /** `fast` for the specialists, `smart` for synthesis. Providers map each tier to a model. */
  tier: 'fast' | 'smart';
  messages: LlmMessage[];
  maxTokens: number;
  temperature?: number;
  /** The structured data the prompt was rendered from. */
  input: unknown;
}

export interface LlmAttempt {
  provider: string;
  model: string;
  ok: boolean;
  status: number | null;
  error: string | null;
  latencyMs: number;
  /** True when the failure was injected by the chaos panel instead of coming from the provider. */
  injected: boolean;
  /** Milliseconds waited before this attempt (backoff, Retry-After or client-side rate limit). */
  waitedMs: number;
  hedge: boolean;
}

export interface LlmResult {
  text: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  attempts: LlmAttempt[];
  /** True when the answer came from the offline rule-based planner, not from a model. */
  offline: boolean;
  /** True when a model gave this answer earlier and it was played back. */
  recorded?: boolean;
}

export interface ProviderCall {
  model: string;
  messages: LlmMessage[];
  maxTokens: number;
  temperature: number;
  json: boolean;
  signal: AbortSignal;
  /** Lets simulated seconds go by. A played back answer takes its time this way. */
  pass?: (seconds: number) => Promise<void>;
}

export interface ProviderAnswer {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Set when the time the call took here says nothing about the model. */
  latencyMs?: number;
}

/** Where recorded answers come from. */
export interface RecordingInfo {
  model: string;
  machine: string;
  recordedAt: string;
}

export interface LlmProvider {
  id: string;
  /** Model per tier. Resolved against the provider's model list at startup. */
  models: { fast: string; smart: string };
  /** Client-side request budget per minute. */
  rpm: number;
  /** How many requests it works on at once. Others wait their turn here, before their timeout starts. */
  parallel?: number;
  /** Replaces the router's time limit for one call. For models on slow hardware. */
  timeoutMs?: number;
  call(req: ProviderCall): Promise<ProviderAnswer>;
  /** Set for a provider that plays back answers a model gave earlier. */
  recording?: RecordingInfo;
  /** A provider that cannot answer everything says here what it can. The router skips it silently otherwise. */
  knows?(messages: LlmMessage[]): boolean;
  listModels?(signal: AbortSignal): Promise<string[]>;
}

export class LlmHttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'LlmHttpError';
  }
}

export class LlmFormatError extends Error {
  constructor(
    message: string,
    readonly raw: string,
  ) {
    super(message);
    this.name = 'LlmFormatError';
  }
}

/** The rule-based stand-in that answers when no model is reachable. */
export type OfflinePlanner = (req: LlmRequest) => string;
