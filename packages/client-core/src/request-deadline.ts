import { CsipTimeoutError, type CsipResponse } from './types.js';

// A resource call and the built-in transport share one timer. Both must stop
// waiting on expiry so the transport can release its circuit probe during DNS.
const deadlines = new WeakMap<AbortSignal, Promise<never>>();

export async function withRequestDeadline(
  method: string, href: string, timeoutMs: number,
  send: (signal: AbortSignal) => Promise<CsipResponse>, parent?: AbortSignal,
): Promise<CsipResponse> {
  parent?.throwIfAborted();
  const inherited = parent && deadlines.get(parent);
  if (parent && inherited) return Promise.race([inherited, send(parent)]);

  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  deadlines.set(signal, expired);
  const timer = setTimeout(() => controller.abort(new CsipTimeoutError(method, href, timeoutMs)), timeoutMs);
  try { return await Promise.race([expired, send(signal)]); }
  finally {
    clearTimeout(timer);
    deadlines.delete(signal);
  }
}
