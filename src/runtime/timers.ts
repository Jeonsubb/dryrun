/**
 * A repeating timer that does not keep a Node process alive. In a browser there is
 * nothing to keep alive. Returns how to stop it.
 */
export function every(ms: number, fn: () => void): () => void {
  const timer: unknown = setInterval(fn, ms);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as { unref: () => void }).unref();
  return () => clearInterval(timer as Parameters<typeof clearInterval>[0]);
}
