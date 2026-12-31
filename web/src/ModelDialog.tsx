import { useEffect, useRef, useState } from 'react';
import type { Api } from './store';

/** The names of the settings are the ones .env.example uses, so a tab and a server are set up the same way. */
const PROVIDERS: { id: string; title: string; key: string; hint: string }[] = [
  { id: 'groq', title: 'Groq', key: 'GROQ_API_KEY', hint: 'gsk_...' },
  { id: 'openai', title: 'OpenAI', key: 'OPENAI_API_KEY', hint: 'sk-...' },
  { id: 'anthropic', title: 'Anthropic', key: 'ANTHROPIC_API_KEY', hint: 'sk-ant-...' },
  { id: 'cerebras', title: 'Cerebras', key: 'CEREBRAS_API_KEY', hint: 'csk-...' },
  { id: 'openrouter', title: 'OpenRouter', key: 'OPENROUTER_API_KEY', hint: 'sk-or-...' },
];
const OWN = 'own';

export function ModelDialog({ api, onClose }: { api: Api; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [provider, setProvider] = useState(PROVIDERS[0]!.id);
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('http://localhost:11434/v1');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => ref.current?.showModal(), []);

  const live = !api.state.meta?.recording;
  const preset = PROVIDERS.find((p) => p.id === provider);
  const ready = preset ? key.trim().length > 8 : url.trim() !== '' && model.trim() !== '';

  const connect = async (settings: Record<string, string> | null) => {
    setBusy(true);
    setProblem(null);
    const wrong = await api.useModel(settings);
    setBusy(false);
    if (wrong) setProblem(wrong);
    else ref.current?.close();
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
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
        <label>
          {provider === OWN ? 'Key, if it needs one' : 'API key'}
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={preset?.hint ?? ''} autoComplete="off" spellCheck={false} />
        </label>
        <p className="hint">The key stays in the memory of this tab and is gone when you close it. Calls go from your browser straight to the provider.</p>
        {problem && (
          <p className="problem" role="alert">
            {problem}
          </p>
        )}
        <div className="row">
          <button className="primary" disabled={!ready || busy}>
            {busy ? 'Asking the provider' : 'Connect'}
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
