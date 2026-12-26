/**
 * Structured output: get JSON out of a model answer and check it against a schema.
 * Models wrap JSON in prose or code fences, cut it off, or get a field wrong. All
 * three are handled here instead of in every agent.
 */
import type { z } from 'zod';

/** Returns the first balanced JSON object in the text, or null. */
export function extractJson(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const src = fenced ? fenced[1]! : text;
  const start = src.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseWith<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, text: string): Parsed<T> {
  const json = extractJson(text);
  if (json === null) return { ok: false, error: 'no complete JSON object found in the answer' };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}` };
  }
  const res = schema.safeParse(raw);
  if (res.success) return { ok: true, value: res.data };
  const why = res.error.issues
    .slice(0, 6)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
  return { ok: false, error: `schema violation: ${why}` };
}
