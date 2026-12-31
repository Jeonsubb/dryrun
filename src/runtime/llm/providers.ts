/**
 * Model providers. Two wire formats cover everything we need: the OpenAI-style
 * chat completions API (Groq, Cerebras, Gemini, OpenRouter, OpenAI, local servers)
 * and the Anthropic Messages API.
 *
 * Keys are read from the environment only. Model names change faster than code,
 * so each tier is a list of preferences that is matched against the provider's
 * own model list at startup.
 */
import { LlmHttpError, type LlmProvider, type ProviderAnswer, type ProviderCall } from './types.js';

interface Preset {
  id: string;
  kind: 'openai' | 'anthropic';
  baseUrl: string;
  keyEnv: string;
  /** Preference order. A string is an exact id, a RegExp picks the newest match. */
  fast: (string | RegExp)[];
  smart: (string | RegExp)[];
  rpm: number;
  jsonMode: boolean;
  /** Extra request fields. Reasoning models are asked to think briefly: the steps are small and the pager is ringing. */
  extra?: Record<string, unknown>;
}

const THINK_LITTLE = { reasoning_effort: 'low' };
/** Thinking counts against the output limit, so models that think get this much more. */
const THINKING_ROOM = 2500;

const PRESETS: Preset[] = [
  {
    id: 'anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    keyEnv: 'ANTHROPIC_API_KEY',
    fast: [/haiku/],
    smart: [/sonnet/, /haiku/],
    rpm: 40,
    jsonMode: false,
  },
  {
    id: 'openai',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    fast: [/^gpt-[\d.]+-mini$/, /^gpt-[\d.]+-nano$/, 'gpt-4o-mini'],
    smart: [/^gpt-[\d.]+-mini$/, 'gpt-4o-mini'],
    rpm: 60,
    jsonMode: true,
  },
  {
    id: 'gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyEnv: 'GEMINI_API_KEY',
    fast: [/gemini-[\d.]+-flash-lite$/, /gemini-[\d.]+-flash$/],
    smart: [/gemini-[\d.]+-flash$/, /gemini-[\d.]+-flash-lite$/],
    rpm: 10,
    jsonMode: true,
    extra: THINK_LITTLE,
  },
  {
    id: 'groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    fast: [/gpt-oss-20b/, /gpt-oss-120b/, /qwen/],
    smart: [/gpt-oss-120b/, /qwen/],
    rpm: 10,
    jsonMode: true,
    extra: THINK_LITTLE,
  },
  {
    id: 'cerebras',
    kind: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    keyEnv: 'CEREBRAS_API_KEY',
    fast: [/qwen/, /gpt-oss-120b/],
    smart: [/gpt-oss-120b/, /qwen/],
    rpm: 25,
    jsonMode: true,
    extra: THINK_LITTLE,
  },
  {
    id: 'openrouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    fast: [/gpt-oss-120b:free$/, /gpt-oss-120b$/],
    smart: [/gpt-oss-120b:free$/, /gpt-oss-120b$/],
    rpm: 15,
    jsonMode: false,
    extra: THINK_LITTLE,
  },
];

function retryAfterMs(res: Response): number | null {
  const h = res.headers.get('retry-after');
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

async function failFrom(res: Response, provider: string): Promise<never> {
  let body = '';
  try {
    body = (await res.text()).slice(0, 300);
  } catch {
    /* body is optional */
  }
  throw new LlmHttpError(`${provider} HTTP ${res.status}: ${body.replace(/\s+/g, ' ')}`, res.status, retryAfterMs(res));
}

const approxTokens = (s: string) => Math.ceil(s.length / 4);

export function openAiCompatible(opts: {
  id: string;
  baseUrl: string;
  apiKey: string;
  models: { fast: string; smart: string };
  rpm: number;
  parallel?: number;
  jsonMode: boolean;
  extra?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): LlmProvider {
  const f = opts.fetchImpl ?? fetch;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` };
  /** Dropped for good when the model turns out not to accept it. */
  let extra = opts.extra;
  return {
    id: opts.id,
    models: opts.models,
    rpm: opts.rpm,
    parallel: opts.parallel,
    async call(req: ProviderCall): Promise<ProviderAnswer> {
      // Newer OpenAI reasoning models take max_completion_tokens and a fixed temperature.
      const strict = opts.id === 'openai' && /^(o\d|gpt-5)/.test(req.model);
      const body: Record<string, unknown> = { model: req.model, messages: req.messages };
      if (strict) body.max_completion_tokens = req.maxTokens;
      else {
        body.max_tokens = req.maxTokens;
        body.temperature = req.temperature;
      }
      if (req.json && opts.jsonMode) body.response_format = { type: 'json_object' };
      const post = (more: Record<string, unknown>) => f(`${opts.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ ...body, ...more }), signal: req.signal });
      let res = await post(extra ? { ...extra, max_tokens: req.maxTokens + THINKING_ROOM } : {});
      if (res.status === 400 && extra) {
        const plain = await post({});
        if (plain.ok) {
          extra = undefined;
          res = plain;
        }
      }
      if (!res.ok) await failFrom(res, opts.id);
      const data = (await res.json()) as {
        choices?: { message?: { content?: string | null }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = data.choices?.[0]?.message?.content ?? '';
      if (!text) throw new LlmHttpError(`${opts.id} returned an empty completion${data.choices?.[0]?.finish_reason === 'length' ? ' (the output limit went into thinking)' : ''}`, 200);
      return {
        text,
        inputTokens: data.usage?.prompt_tokens ?? approxTokens(req.messages.map((m) => m.content).join('\n')),
        outputTokens: data.usage?.completion_tokens ?? approxTokens(text),
      };
    },
    async listModels(signal: AbortSignal): Promise<string[]> {
      const res = await f(`${opts.baseUrl}/models`, { headers, signal });
      if (!res.ok) await failFrom(res, opts.id);
      const data = (await res.json()) as { data?: { id?: string; name?: string }[]; models?: { name?: string }[] };
      const ids = (data.data ?? []).map((m) => String(m.id ?? m.name ?? '')).filter(Boolean);
      return ids.map((id) => id.replace(/^models\//, ''));
    },
  };
}

export function anthropic(opts: {
  apiKey: string;
  models: { fast: string; smart: string };
  rpm: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): LlmProvider {
  const f = opts.fetchImpl ?? fetch;
  const baseUrl = opts.baseUrl ?? 'https://api.anthropic.com/v1';
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' };
  // Asked for by the API when a page calls it. Here that is somebody using their own key in their own tab.
  if ('WorkerGlobalScope' in globalThis) headers['anthropic-dangerous-direct-browser-access'] = 'true';
  return {
    id: 'anthropic',
    models: opts.models,
    rpm: opts.rpm,
    async call(req: ProviderCall): Promise<ProviderAnswer> {
      const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const messages = req.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content }));
      const res = await f(`${baseUrl}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens, temperature: req.temperature, system, messages }),
        signal: req.signal,
      });
      if (!res.ok) await failFrom(res, 'anthropic');
      const data = (await res.json()) as {
        content?: { type: string; text?: string }[];
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text = (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
      if (!text) throw new LlmHttpError('anthropic returned an empty completion', 200);
      return {
        text,
        inputTokens: data.usage?.input_tokens ?? approxTokens(system + messages.map((m) => m.content).join('\n')),
        outputTokens: data.usage?.output_tokens ?? approxTokens(text),
      };
    },
    async listModels(signal: AbortSignal): Promise<string[]> {
      const res = await f(`${baseUrl}/models?limit=100`, { headers, signal });
      if (!res.ok) await failFrom(res, 'anthropic');
      const data = (await res.json()) as { data?: { id: string }[] };
      return (data.data ?? []).map((m) => m.id);
    },
  };
}

function firstPref(prefs: (string | RegExp)[]): string {
  const exact = prefs.find((p) => typeof p === 'string');
  return typeof exact === 'string' ? exact : '';
}

/** Picks the best available model for a preference list. Newest match wins for patterns. */
export function pickModel(available: string[], prefs: (string | RegExp)[]): string | null {
  for (const p of prefs) {
    if (typeof p === 'string') {
      if (available.includes(p)) return p;
    } else {
      const hits = available.filter((id) => p.test(id) && !/(preview|exp|tts|audio|image|embed|vision|guard)/i.test(id));
      if (hits.length > 0) return hits.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]!;
    }
  }
  return null;
}

export interface ProviderSetup {
  provider: LlmProvider;
  prefs: { fast: (string | RegExp)[]; smart: (string | RegExp)[] };
}

/** Builds the provider chain from environment variables. No key, no provider. */
export function providersFromEnv(env: Record<string, string | undefined>): ProviderSetup[] {
  const out: ProviderSetup[] = [];
  if (env.LLM_BASE_URL && env.LLM_MODEL) {
    const models = { fast: env.LLM_MODEL_FAST ?? env.LLM_MODEL, smart: env.LLM_MODEL_SMART ?? env.LLM_MODEL };
    out.push({
      provider: openAiCompatible({
        id: env.LLM_PROVIDER_NAME ?? 'custom',
        baseUrl: env.LLM_BASE_URL.replace(/\/+$/, ''),
        apiKey: env.LLM_API_KEY ?? 'none',
        models,
        rpm: Number(env.LLM_RPM ?? 60),
        parallel: Number(env.LLM_PARALLEL ?? 0),
        jsonMode: env.LLM_JSON_MODE !== 'off',
      }),
      prefs: { fast: [models.fast], smart: [models.smart] },
    });
  }
  for (const p of PRESETS) {
    const key = env[p.keyEnv];
    if (!key) continue;
    const up = p.id.toUpperCase();
    const fast = env[`${up}_MODEL_FAST`] ? [env[`${up}_MODEL_FAST`]!] : p.fast;
    const smart = env[`${up}_MODEL_SMART`] ? [env[`${up}_MODEL_SMART`]!] : p.smart;
    const models = { fast: firstPref(fast), smart: firstPref(smart) };
    const rpm = Number(env[`${up}_RPM`] ?? p.rpm);
    const provider =
      p.kind === 'anthropic'
        ? anthropic({ apiKey: key, models, rpm })
        : openAiCompatible({ id: p.id, baseUrl: p.baseUrl, apiKey: key, models, rpm, jsonMode: p.jsonMode, extra: p.extra });
    out.push({ provider, prefs: { fast, smart } });
  }
  const order = (env.LLM_ORDER ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (order.length > 0) {
    out.sort((a, b) => {
      const ia = order.indexOf(a.provider.id);
      const ib = order.indexOf(b.provider.id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  }
  return out;
}

/**
 * Asks each provider which models it has and settles the model per tier. A
 * provider whose key is rejected or that has no usable model is dropped, with
 * the reason returned so that the server can log it.
 */
export async function resolveProviders(setups: ProviderSetup[], timeoutMs = 8000): Promise<{ ready: LlmProvider[]; notes: string[] }> {
  const ready: LlmProvider[] = [];
  const notes: string[] = [];
  await Promise.all(
    setups.map(async ({ provider, prefs }) => {
      if (!provider.listModels) {
        ready.push(provider);
        return;
      }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const available = await provider.listModels(ctl.signal);
        const fast = pickModel(available, prefs.fast);
        const smart = pickModel(available, prefs.smart) ?? fast;
        if (!fast || !smart) {
          notes.push(`${provider.id}: no usable model among ${available.length} listed; skipped`);
          return;
        }
        provider.models = { fast, smart };
        ready.push(provider);
        notes.push(`${provider.id}: fast=${fast} smart=${smart}`);
      } catch (e) {
        const status = e instanceof LlmHttpError ? e.status : null;
        if (status === 401 || status === 403) {
          notes.push(`${provider.id}: key rejected (HTTP ${status}); skipped`);
        } else if (provider.models.fast && provider.models.smart) {
          // The model list is optional. Keep the provider with its configured names.
          ready.push(provider);
          notes.push(`${provider.id}: model list unavailable, using fast=${provider.models.fast} smart=${provider.models.smart}`);
        } else {
          notes.push(`${provider.id}: model list unavailable and no model configured; skipped`);
        }
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const order = setups.map((s) => s.provider.id);
  ready.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return { ready, notes };
}
