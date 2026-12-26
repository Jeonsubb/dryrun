/**
 * Seeded PRNG (mulberry32). The state lives inside the world object so that a
 * forked world continues the exact same random stream as the original.
 */
export interface HasRng {
  rngState: number;
}

export function rand(w: HasRng): number {
  w.rngState = (w.rngState + 0x6d2b79f5) | 0;
  let t = w.rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Multiplicative noise of +/- pct/2 around x. */
export function jitter(w: HasRng, x: number, pct = 0.06): number {
  return x * (1 + (rand(w) - 0.5) * pct);
}

export function pick<T>(w: HasRng, items: readonly T[]): T {
  return items[Math.floor(rand(w) * items.length)]!;
}
