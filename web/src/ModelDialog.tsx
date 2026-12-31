import { useEffect, useRef, useState } from 'react';
import type { Api } from './store';
import { transport } from './transport';

/** The names of the settings are the ones .env.example uses, so a tab and a server are set up the same way. */
const PROVIDERS: { id: string; title: string; key: string; hint: string }[] = [
  { id: 'groq', title: 'Groq', key: 'GROQ_API_KEY', hint: 'gsk_...' },
  { id: 'openai', title: 'OpenAI', key: 'OPENAI_API_KEY', hint: 'sk-...' },
  { id: 'anthropic', title: 'Anthropic', key: 'ANTHROPIC_API_KEY', hint: 'sk-ant-...' },
  { id: 'cerebras', title: 'Cerebras', key: 'CEREBRAS_API_KEY', hint: 'csk-...' },
  { id: 'openrouter', title: 'OpenRouter', key: 'OPENROUTER_API_KEY', hint: 'sk-or-...' },
];
const OWN = 'own';
const TAB = 'tab';
/** Models that run on the visitor's graphics card, with what they cost to get. */
const IN_TAB: { id: string; title: string }[] = [
  { id: 'Qwen3.5-2B-q4f16_1-MLC', title: 'Qwen3.5 2B, 1.1 GB to download, needs 3 GB of graphics memory' },
  { id: 'Qwen3.5-4B-q4f16_1-MLC', title: 'Qwen3.5 4B, 2.4 GB to download, needs 5 GB' },
  { id: 'Qwen3.5-9B-q4f16_1-MLC', title: 'Qwen3.5 9B, 5.1 GB to download, needs 8 GB' },
];

export function ModelDialog({ api, onClose }: { api: Api; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [provider, setProvider] = useState(PROVIDERS[0]!.id);
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('http://localhost:11434/v1');
  const [model, setModel] = useState('');
  const [small, setSmall] = useState(IN_TAB[1]!.id);
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => ref.current?.showModal(), []);

  const live = !api.state.meta?.recording;
  const preset = PROVIDERS.find((p) => p.id === provider);
  const ready = provider === TAB || (preset ? key.trim().length > 8 : url.trim() !== '' && model.trim() !== '');

  useEffect(() => {
    if (!busy || provider !== TAB) return;
    const t = window.setInterval(() => void transport.send('GET', '/api/model/loading').then((r) => setProgress(r.data?.text ?? '')), 500);
    return () => window.clearInterval(t);
  }, [busy, provider]);

  const connect = async (settings: Record<string, string> | null) => {
    setBusy(true);
    setProblem(null);
    const wrong = await api.useModel(settings);
    // A model on a laptop needs its time. At normal speed the incident does not run away from it.
    if (!wrong && settings?.MODEL_IN_TAB) await api.post('/speed', { speed: 1 });
    setBusy(false);
    setProgress('');
    if (wrong) setProblem(wrong);
    else ref.current?.close();
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    if (provider === TAB) return void connect({ MODEL_IN_TAB: small });
    void connect(preset ? { [preset.key]: key.trim() } : { LLM_PROVIDER_NAME: 'own', LLM_BASE_URL: url.trim(), LLM_MODEL: model.trim(), LLM_PARALLEL: '1', ...(key.trim() ? { LLM_API_KEY: key.trim() } : {}) });
  };

  return (
    <dialog ref={ref} className="about model-dialog" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current?.close()}>
      <form onSubmit={submit}>
        <h2>Connect a live model</h2>
        <p>
          The recorded answers only fit the situations under "Start here". With a model of your own the agents also handle whatever you break yourself, live. One incident is about eight calls and 15,000
          tokens.
        </p>
        <label>
          Provider
          <select value={provider} onChange={(e) => setProvider(e.target.value)}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
            <option value={OWN}>Your own server (Ollama, LM Studio, vLLM)</option>
            <option value={TAB}>None: run a small model in this tab</option>
          </select>
        </label>
        {provider === OWN && (
          <>
            <label>
              Address
              <input value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
            </label>
            <label>
              Model
              <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="qwen3:8b" spellCheck={false} />
            </label>
            <p className="hint">It has to speak the OpenAI chat API and allow requests from this page. For Ollama: OLLAMA_ORIGINS="{window.location.origin}" ollama serve</p>
          </>
        )}
        {provider === TAB ? (
          <>
            <label>
              Model
              <select value={small} onChange={(e) => setSmall(e.target.value)}>
                {IN_TAB.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
              </select>
            </label>
            <p className="hint">
              {'gpu' in navigator
                ? 'It runs on your graphics card. No key, and not even a prompt leaves this tab. The download comes from Hugging Face and stays in the cache of your browser. Expect several minutes per incident on a laptop.'
                : 'This browser does not offer WebGPU. Chrome and Edge do.'}
            </p>
            {progress && (
              <p className="hint progress" role="status">
                {progress}
              </p>
            )}
          </>
        ) : (
          <>
            <label>
              {provider === OWN ? 'Key, if it needs one' : 'API key'}
              <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={preset?.hint ?? ''} autoComplete="off" spellCheck={false} />
            </label>
            <p className="hint">The key stays in the memory of this tab and is gone when you close it. Calls go from your browser straight to the provider.</p>
          </>
        )}
        {problem && (
          <p className="problem" role="alert">
            {problem}
          </p>
        )}
        <div className="row">
          <button className="primary" disabled={!ready || busy}>
            {busy ? (provider === TAB ? 'Loading the model' : 'Asking the provider') : provider === TAB ? 'Download and start' : 'Connect'}
          </button>
          {live && (
            <button type="button" disabled={busy} onClick={() => void connect(null)}>
              Back to the recorded answers
            </button>
          )}
          <button type="button" onClick={() => ref.current?.close()}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}
