/**
 * Recorded model answers.
 *
 * The public demo has no key to give away and should not depend on one. So its five
 * situations are answered from a recording: what a real model said when it was given
 * exactly this prompt. The key of an answer is a hash of the prompt. A run on the
 * simulated clock is reproducible to the second, so a situation that is played again
 * asks the same questions. Whatever is not in the recording (a fault somebody injects
 * by hand, a plan somebody rejects) gets no recorded answer, and the router moves on to
 * the next provider or to the rule planner.
 *
 * Only the answers of the model are recorded. The tools, the rehearsals, the policy,
 * the changes and the checks run every time.
 */
import { LlmHttpError, type LlmMessage, type LlmProvider, type RecordingInfo } from './types.js';

export interface RecordedAnswer {
  key: string;
  /** Which agent asked, for people who read the file. */
  agent: string;
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** How long the model took when this was recorded. */
  latencyMs: number;
  /** Simulated seconds the answer takes when it is played back. */
  seconds: number;
}

export interface Recording extends RecordingInfo {
  answers: RecordedAnswer[];
}

function fnv1a(text: string, seed: number): string {
  let h = seed;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function promptKey(messages: LlmMessage[]): string {
  const text = messages.map((m) => `${m.role}\n${m.content}`).join('\n\n');
  return fnv1a(text, 2166136261) + fnv1a(text, 0x5bd1e995);
}

export function recordedProvider(recording: Recording): LlmProvider {
  const answers = new Map(recording.answers.map((a) => [a.key, a]));
  const { model, machine, recordedAt } = recording;
  return {
    id: 'recorded',
    models: { fast: model, smart: model },
    rpm: 1e9,
    recording: { model, machine, recordedAt },
    knows: (messages) => answers.has(promptKey(messages)),
    async call(req) {
      const a = answers.get(promptKey(req.messages));
      if (!a) throw new LlmHttpError('there is no recorded answer to this prompt', 404);
      await req.pass?.(a.seconds);
      return { text: a.text, inputTokens: a.inputTokens, outputTokens: a.outputTokens, latencyMs: a.latencyMs };
    },
  };
}
