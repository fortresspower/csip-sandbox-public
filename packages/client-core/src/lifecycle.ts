import { claim, domain, effectsFor, isFinalResponse, markCompleted, members, recover, rememberHolds, responseId, retain, saveHolds, serial, step, type Order } from './control-state.js';
import { DEFAULT_WORK_CONCURRENCY, mapConcurrent } from './concurrency.js';
import { CsipDiscoveryError, type ResourceClient } from './resource-client.js';
import type { ControlIntent } from './controls.js';
import type { SessionStore, StoredResponseEffect } from './session-store.js';
import type { CsipResponseStatus } from './wire-types.js';

export type LifecycleOutcome =
  | 'accepted'
  | 'started'
  | 'completed'
  | 'declined'
  | 'cancelled'
  | 'superseded'
  | 'no_participation'
  | 'rejected'
  | 'failed';

const OUTCOME_STATUS: Readonly<Record<LifecycleOutcome, CsipResponseStatus>> = {
  accepted: 1,
  started: 2,
  completed: 3,
  declined: 4,
  cancelled: 6,
  superseded: 7,
  no_participation: 10,
  rejected: 252,
  failed: 253,
};

/** Builds deterministic response effects without consulting or mutating durable state. */
export function controlResponseEffects(
  intent: ControlIntent,
  status: CsipResponseStatus,
  createdDateTime: number,
  endDeviceLfdi?: string,
): StoredResponseEffect[] {
  const flag = status === 1 ? 1 : status === 11 ? 4 : 2;
  if (!(Number.parseInt(intent.responseRequired, 16) & flag)) return [];
  if (!intent.replyTo) {
    throw new CsipDiscoveryError(`control ${intent.wireMrid} requests a response without replyTo`);
  }
  const replyTo = intent.replyTo;
  const recipients = endDeviceLfdi === undefined
    ? intent.assignedLFDIs
    : intent.assignedLFDIs.filter((lFDI) => lFDI === endDeviceLfdi);
  if (endDeviceLfdi !== undefined && recipients.length === 0) {
    throw new CsipDiscoveryError(`control ${intent.wireMrid} is not assigned to EndDevice ${endDeviceLfdi}`);
  }
  return recipients.map((lFDI) => ({
    id: responseId(intent.internalEventId, lFDI, status),
    ...(status === 6 || status === 7 ? { origin: 'host' as const } : {}),
    internalEventId: intent.internalEventId,
    href: replyTo,
    response: { createdDateTime, endDeviceLFDI: lFDI, status, subject: intent.wireMrid },
    sent: false,
  }));
}

export async function queueControlResponse(
  store: SessionStore, intent: ControlIntent, status: CsipResponseStatus, time: number, device?: string,
): Promise<number> {
  return (await report(store, intent.internalEventId, status, time, device, true)).length;
}

export function pendingControlResponseEffects(
  store: SessionStore, intent: ControlIntent, status: CsipResponseStatus, time: number, device?: string,
): Promise<StoredResponseEffect[]> {
  return report(store, intent.internalEventId, status, time, device, false);
}

function report(store: SessionStore, id: string, status: CsipResponseStatus, time: number, device: string | undefined, save: boolean) {
  return step(store, id, async order => {
    if (!order) throw new CsipDiscoveryError(`unknown control outcome route: ${id}`);
    const { intent, admissionState, finalStatusByLFDI: choices } = order;
    const current = members(intent.assignedLFDIs);
    if (device !== undefined && !current.has(device) && !order.removedLFDIs?.includes(device)) {
      if (order.removedLFDIs && choices[device] !== undefined) return [];
      if (order.removedLFDIs || (await store.loadResponseEffect(responseId(id, device, 6)))?.origin !== 'poll') {
        throw new CsipDiscoveryError(`control ${intent.wireMrid} is not assigned to EndDevice ${device}`);
      }
    }
    if (admissionState !== 'accepted' && admissionState !== 'uncertain') return [];
    const finished = new Set(order.completedLFDIs);
    const departing = new Set(order.pendingRemovalLFDIs);
    const final = isFinalResponse(status);
    const recipients = (device === undefined ? intent.assignedLFDIs : [device]).filter(d =>
      !finished.has(d) && choices[d] !== null && (final || (current.has(d) && !departing.has(d) && order.lastStatus < 2 && choices[d] === undefined)));
    if (!recipients.length) return [];
    const candidates = controlResponseEffects({ ...intent, assignedLFDIs: recipients }, status, time);
    const previous = await effectsFor(store, candidates.map(({ response: { endDeviceLFDI: d } }) =>
      responseId(id, d, choices[d] ?? status)));
    const queued = new Set(order.provisionalResponses?.map(e => e.id));
    const effects = candidates.filter((effect, i) => !queued.has(effect.id)
      && (!previous[i] || (final && previous[i]?.origin === 'poll' && !previous[i].attempted && !previous[i].sent)));
    if (final) for (const effect of effects) effect.origin = 'host';
    if (!save || (!final && !effects.length)) return effects;
    if (final) {
      for (const d of recipients) finished.add(d);
      markCompleted(order, finished);
      for (const effect of effects) choices[effect.response.endDeviceLFDI] = status;
    }
    if (admissionState === 'uncertain') {
      order.provisionalResponses = [...(order.provisionalResponses ?? []), ...effects];
      await store.completeControlAdmission(order, []);
    } else await store.completeControlAdmission(order, effects);
    return effects;
  });
}

export interface LifecycleResponderOptions {
  resources: ResourceClient;
  store: SessionStore;
  now?: () => number;
}

export class LifecycleResponder {
  #scannedAt = -1;

  constructor(private readonly options: LifecycleResponderOptions) {}

  async recordOutcome(id: string, outcome: LifecycleOutcome, device?: string): Promise<number> {
    const time = this.options.now?.() ?? Math.floor(Date.now() / 1000);
    return (await report(this.options.store, id, OUTCOME_STATUS[outcome], time, device, true)).length;
  }

  async flushResponses() {
    const { store, resources } = this.options;
    let sent = 0, failed = 0;
    // A discarded legacy 252 is invisible to the pending list. Use that scan for
    // read-only preparation only if no writer overlapped it.
    const state = domain(store);
    const revision = state.tails.size ? -1 : state.writes;
    const scanned = new Map<string, Order>();
    // Keep only held identities between flushes. A lost write acknowledgement
    // invalidates the scan, including for silent holds with no pending effect.
    if (this.#scannedAt !== state.failures) await serial(store, 'scan\0', async () => {
      if (this.#scannedAt === state.failures) return;
      const failures = state.failures;
      const prior = new Map(state.held);
      for (const record of await store.listControls()) {
        const id = record.internalEventId;
        try {
          const order = record.finalStatusByLFDI ? record as Order : await step(store, id, async current => current);
          if (!order) continue;
          scanned.set(id, order);
          // Preserve holds committed while the inventory was being read.
          if (prior.get(id) === state.held.get(id)) rememberHolds(store, order);
        } catch { failed++; }
      }
      if (!failed) this.#scannedAt = failures;
    });
    const groups = new Map<string, StoredResponseEffect[]>();
    const releases = new Map<string, () => void>();
    const unconfirmed = new Set(state.posted);
    const pending = await store.listPendingResponses().catch(error => {
      state.failures++;
      throw error;
    });
    // A save may have committed before throwing. Forget only older acknowledgements
    // absent from this scan, never posts that raced the read.
    if (unconfirmed.size) {
      for (const effect of pending) unconfirmed.delete(effect.id);
      for (const id of unconfirmed) state.posted.delete(id);
    }
    for (const effect of pending) {
      const id = effect.internalEventId;
      const key = id + '\0' + effect.response.endDeviceLFDI;
      if (!releases.has(id)) releases.set(id, retain(store, id, revision === state.writes ? scanned.get(id) : undefined));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(effect);
    }
    try {
      await mapConcurrent([...groups], DEFAULT_WORK_CONCURRENCY, async ([key, group]) => {
        await claim(store, key, async () => {
          const id = group[0].internalEventId;
          try {
            for (;;) {
              const effect = await step(store, id, order => prepare(store, order, group), !legacyWithdrawal(group));
              if (!effect) break;
              if (!state.posted.has(effect.id)) {
                await resources.postControlResponse(effect.href, effect.response);
                state.posted.add(effect.id);
              }
              await serial(store, id, () => store.saveResponseEffect({ ...effect, sent: true }));
              state.posted.delete(effect.id);
              sent++;
              if (isFinalResponse(effect.response.status)) break;
            }
          } catch { failed++; }
        }, true);
      });
    } finally { for (const release of releases.values()) release(); }
    const held = [];
    for (const [internalEventId, devices] of state.held) {
      for (const lFDI of devices) held.push({ internalEventId, lFDI });
    }
    return { sent, failed, ...(held.length ? { held } : {}) };
  }
}

function legacyWithdrawal(group: StoredResponseEffect[]) {
  return group.some(e => !e.origin && [6, 7].includes(e.response.status));
}

async function prepare(store: SessionStore, order: Order | undefined, group: StoredResponseEffect[]) {
  if (!order) return;
  const { intent, admissionState, internalEventId, finalStatusByLFDI: choices } = order;
  const d = group[0].response.endDeviceLFDI;
  const current = members(intent.assignedLFDIs).has(d);
  if (current && (admissionState === 'pending' || admissionState === 'uncertain')) return;
  if (choices[d] === undefined && current && admissionState === 'accepted'
    && legacyWithdrawal(group)) {
    await recover(store, order, [d], [6, 7]);
    await saveHolds(store, order, current => store.saveControl(current));
  }
  const choice = choices[d];
  if (choice === null) return;
  const ids = new Set([responseId(internalEventId, d, 1), responseId(internalEventId, d, 2), ...group.map(e => e.id)]);
  // Progress queued after the flush read its list still goes out before the final.
  if (choice) for (const status of [5, 11, 12, choice] as const) ids.add(responseId(internalEventId, d, status));
  const effects = await effectsFor(store, [...ids]);
  const final = effects.find(e => e?.response.status === choice);
  let progress: StoredResponseEffect | undefined;
  for (const effect of effects) {
    if (!effect || effect.sent || effect === final) continue;
    if (isFinalResponse(effect.response.status)) {
      if (!choice) continue;
    } else if (admissionState === 'accepted' && (current || (order.removedLFDIs && members(order.removedLFDIs).has(d)))
      && !final?.attempted && !final?.sent) {
      progress ??= effect;
      continue;
    }
    await store.saveResponseEffect({ ...effect, sent: true, discarded: true });
  }
  if (progress) return progress;
  if (!final || final.sent || final.discarded) return;
  if (!final.attempted) {
    final.attempted = true;
    await store.saveResponseEffect(final);
  }
  return final;
}
