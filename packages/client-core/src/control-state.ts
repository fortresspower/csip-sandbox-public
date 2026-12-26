import { CsipDiscoveryError } from './resource-client.js';
import { DEFAULT_WORK_CONCURRENCY } from './concurrency.js';
import type { ControlIntent } from './controls.js';
import { controlAdmissionState, type SessionStore, type StoredControl, type StoredResponseEffect } from './session-store.js';
import type { CsipResponseStatus } from './wire-types.js';

export function latestControlEnd(intent: ControlIntent): number {
  return intent.interval.start + intent.interval.duration
    + Math.max(0, intent.randomizeStart ?? 0) + Math.max(0, intent.randomizeDuration ?? 0);
}

export function responseId(eventId: string, lFDI: string, status: CsipResponseStatus): string {
  return `${eventId}\0${lFDI}\0${status}`;
}

const finals: CsipResponseStatus[] = [3, 4, 6, 7, 8, 9, 10, 13, 14, 252, 253, 254];
export const isFinalResponse = (status: CsipResponseStatus) => finals.includes(status);
export async function effectsFor(store: SessionStore, ids: string[]) {
  if (!ids.length) return [];
  return store.loadResponseEffects?.(ids) ?? Promise.all(ids.map(id => store.loadResponseEffect(id)));
}

/**
 * New → pending (frozen recipients), or withdrawn on terminal status or expiry.
 * Pending → uncertain before dispatch. Unknown result → reconcile that exact intent.
 * Uncertain → accepted + receipt, rejected + 252, or pending survivors after non-admission.
 * Departure → 6/7 and, if accepted, one lifecycle update for the unfinished group.
 * During uncertainty retain departures and provisional reports until the result.
 * Host final → completed, replacing only an unattempted choice. Lifecycle ack closes only its update.
 * Wire → chosen → attempted → sent. After attempt retry only the same effect.
 */
export type Order = StoredControl & Required<Pick<StoredControl, 'finalStatusByLFDI'>>;

const domains = new WeakMap<SessionStore, {
  tails: Map<string, Promise<unknown>>;
  rounds: Map<string, { canAdmit: (id: string) => boolean; rejected: Set<string> }>;
  claims: Set<string>;
  posted: Set<string>;
  held: Map<string, string[]>;
  failures: number;
  writes: number;
  slots: number;
  waiting: Array<() => void>;
  views: Map<string, { users: number; order?: Order; preview?: Order }>;
}>();

export function domain(store: SessionStore) {
  if (!domains.has(store)) domains.set(store, {
    tails: new Map(), rounds: new Map(), claims: new Set(), posted: new Set(), views: new Map(),
    held: new Map(), failures: 0, writes: 0, slots: DEFAULT_WORK_CONCURRENCY, waiting: [],
  });
  return domains.get(store)!;
}

export async function serial<T>(store: SessionStore, key: string, run: () => Promise<T>) {
  const { tails } = domain(store);
  const current = (tails.get(key) ?? Promise.resolve()).then(run, run);
  tails.set(key, current);
  try { return await current; }
  catch (error) {
    // A failed store call can leave the durable outcome of an order unknown.
    if (!(error instanceof CsipDiscoveryError)) domain(store).failures++;
    throw error;
  }
  finally { if (tails.get(key) === current) tails.delete(key); }
}

export async function claim<T>(store: SessionStore, key: string, run: () => Promise<T>, send = false) {
  const pool = domain(store);
  const { claims } = pool;
  if (claims.has(key)) return;
  claims.add(key);
  if (send && !pool.slots) await new Promise<void>(resolve => pool.waiting.push(resolve));
  else if (send) pool.slots--;
  try { return await run(); }
  finally {
    claims.delete(key);
    if (send && pool.waiting.length) pool.waiting.shift()!();
    else if (send) pool.slots++;
  }
}

// Only a drain retains a view between steps. Writers refresh it and failed writes invalidate it.
export function retain(store: SessionStore, id: string, preview?: Order) {
  const { views } = domain(store);
  const view = views.get(id) ?? { users: 0, preview };
  views.set(id, view);
  view.users++;
  return () => { if (!--view.users) views.delete(id); };
}

const indices = new WeakMap<string[], Set<string>>();

export function members(ids: string[]) {
  if (!indices.has(ids)) indices.set(ids, new Set(ids));
  return indices.get(ids)!;
}

export function step<T>(store: SessionStore, id: string, run: (order?: Order) => Promise<T>, readOnly = false) {
  return serial(store, id, async () => {
    const state = domain(store);
    const view = state.views.get(id);
    if (!readOnly) {
      state.writes++;
      if (view) delete view.preview;
    }
    let order = view?.order ?? view?.preview;
    if (!order) {
      const record = await store.loadControl(id);
      if (record) {
        order = record as Order;
        if (!record.finalStatusByLFDI) {
          order.admissionState = controlAdmissionState(record);
          order.finalStatusByLFDI = {};
          await recover(store, order, [...record.intent.assignedLFDIs, ...(record.removedLFDIs ?? [])], finals);
          await saveHolds(store, order, current => store.saveControl(current));
        }
        if (view) view.order = order;
      }
    }
    try { return await run(order); }
    catch (error) {
      if (view && !readOnly) delete view.order;
      throw error;
    }
  });
}

/** A save that throws can still have stored a hold, so the next flush scans again. */
export async function saveHolds(store: SessionStore, order: Order, save: (order: Order) => Promise<void>) {
  try { await save(order); }
  catch (error) {
    domain(store).failures++;
    throw error;
  }
  rememberHolds(store, order);
}

export function rememberHolds(store: SessionStore, order: Order) {
  const { held } = domain(store);
  const devices = Object.keys(order.finalStatusByLFDI).filter(id => order.finalStatusByLFDI[id] === null);
  if (devices.length) held.set(order.internalEventId, devices);
  else held.delete(order.internalEventId);
}

export function markCompleted(order: Order, finished: Set<string>) {
  order.completedLFDIs = [...finished];
  if (order.pendingRemovalLFDIs) {
    order.pendingRemovalLFDIs = order.pendingRemovalLFDIs.filter(d => !finished.has(d));
    if (!order.pendingRemovalLFDIs.length) delete order.pendingRemovalLFDIs;
  }
}

// Keep the legacy choice separate from evidence of a delivery attempt.
export async function recover(store: SessionStore, order: Order, recipients: string[], statuses: CsipResponseStatus[]) {
  const { internalEventId, finalStatusByLFDI: choices } = order;
  if (!(Number.parseInt(order.intent.responseRequired, 16) & 2)) return;
  const ids = recipients.filter(id => choices[id] === undefined);
  if (!ids.length) return;
  const effects = await effectsFor(store, ids.flatMap(id => statuses.map(s => responseId(internalEventId, id, s))));
  const completed = new Set(order.completedLFDIs);
  for (const [i, id] of ids.entries()) {
    const matches = effects.slice(i * statuses.length, (i + 1) * statuses.length)
      .filter((e): e is StoredResponseEffect => !!e && !e.discarded && e.origin !== 'poll');
    const lost = matches.find(e => e.response.status === 252 && e.sent && !e.attempted && order.admissionState === 'accepted');
    const credible = matches.filter(e => e !== lost);
    // During uncertain admission 0.7.1 deferred poll responses until reconciliation.
    // An execution final already stored at that point came from the host.
    if (matches.some(e => e.origin === 'host' || order.admissionState === 'uncertain'
      || (order.admissionState === 'accepted' && ![6, 7].includes(e.response.status)))) completed.add(id);
    if (credible.length > 1) { choices[id] = null; continue; }
    const effect = credible[0] ?? lost;
    if (!effect) continue;
    choices[id] = effect.response.status;
    if (effect === lost) await store.saveResponseEffect({ ...effect, sent: false });
  }
  if (completed.size) markCompleted(order, completed);
}
