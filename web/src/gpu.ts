/**
 * A model on the visitor's own graphics card, in the same worker as everything else. With it
 * nothing leaves the tab, not even a prompt. WebLLM is fetched from a CDN when somebody asks
 * for this and not before; it keeps the weights in the browser's cache.
 */
import { LlmHttpError, type LlmProvider } from '../../src/runtime/llm/types';

const LIBRARY = 'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm';
/** Prompt and answer together. The commander's longest prompt is about 4,000 tokens. */
const CONTEXT = 8192;
/** One call on a slow card. The router's own limits are made for providers in a data center. */
const PATIENCE_MS = 240_000;
/** One lost connection should not end a download of a gigabyte. */
const ATTEMPTS = 6;

/** The part of WebLLM that is used here. */
interface Engine {
  chat: {
    completions: {
      create(req: Record<string, unknown>): Promise<{ choices: { message: { content: string | null } }[]; usage?: { prompt_tokens: number; completion_tokens: number } }>;
    };
  };
  interruptGenerate(): void;
  unload(): Promise<void>;
}
interface WebLlm {
  CreateMLCEngine(id: string, config: { initProgressCallback: (p: { progress: number; text: string }) => void }, chat: { context_window_size: number }): Promise<Engine>;
}

let running: Engine | null = null;

/** Frees the memory of the card. */
export async function stopModel(): Promise<void> {
  const e = running;
  running = null;
  await e?.unload().catch(() => {});
}

/** What has arrived stays in the cache of the browser, so a new attempt goes on where the last one stopped. */
async function load(lib: WebLlm, id: string, onProgress: (text: string) => void): Promise<Engine> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await lib.CreateMLCEngine(id, { initProgressCallback: (p) => onProgress(p.text.replace(/ It can take a while.*$/s, '')) }, { context_window_size: CONTEXT });
    } catch (e) {
      if (attempt === ATTEMPTS || !/network|fetch/i.test(String(e))) throw e;
      onProgress('The connection was lost. Going on from there.');
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

export async function modelInTab(id: string, onProgress: (text: string) => void): Promise<LlmProvider> {
  if (!('gpu' in navigator)) throw new Error('This browser does not offer WebGPU. Chrome and Edge do.');
  await stopModel();
  onProgress('Loading WebLLM');
  const lib = (await import(/* @vite-ignore */ LIBRARY)) as WebLlm;
  const engine = await load(lib, id, onProgress);
  running = engine;
  const name = id.replace(/-q4f16.*$/, '').replace(/-(\d)/, ' $1');
  return {
    id: 'this tab',
    models: { fast: name, smart: name },
    rpm: 1e9,
    parallel: 1,
    timeoutMs: PATIENCE_MS,
    async call(req) {
      const stop = () => engine.interruptGenerate();
      req.signal.addEventListener('abort', stop, { once: true });
      try {
        const res = await engine.chat.completions.create({
          messages: req.messages,
          max_tokens: req.maxTokens,
          temperature: req.temperature,
          // The answer is held to JSON while it is being written. Whether it is the right JSON is checked by the caller.
          response_format: { type: 'json_object', schema: '{"type":"object"}' },
          extra_body: { enable_thinking: false },
        });
        req.signal.throwIfAborted();
        const text = res.choices[0]?.message.content ?? '';
        if (!text) throw new LlmHttpError('the model in this tab returned an empty answer', 200);
        return { text, inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0 };
      } finally {
        req.signal.removeEventListener('abort', stop);
      }
    },
  };
}
