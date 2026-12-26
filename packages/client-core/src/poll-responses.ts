import type { ControlLifecycleUpdate } from './controls.js';
import { recover, saveHolds, type Order } from './control-state.js';
import { controlResponseEffects } from './lifecycle.js';
import type { SessionStore, StoredLifecycleEffect, StoredResponseEffect } from './session-store.js';

export function lifecycleEffects(update: ControlLifecycleUpdate): StoredLifecycleEffect[] {
  return update.assignedLFDIs.map(id => ({
    id: update.internalEventId + '\0' + id, update: { ...update, assignedLFDIs: [id] }, sent: false,
  }));
}

/** Resolve departures against the current admission, including earlier partial losses. */
export async function settle(store: SessionStore, order: Order, now: number, responses: StoredResponseEffect[] = []) {
  const { intent, internalEventId, admissionState, lastStatus, finalStatusByLFDI: choices } = order;
  const accepted = admissionState === 'accepted';
  const prior = new Set(order.pendingRemovalLFDIs);
  const leaving = intent.assignedLFDIs.filter(id => prior.has(id) || lastStatus >= 2);
  const updates: ControlLifecycleUpdate[] = [];
  const effects: StoredLifecycleEffect[] = [];
  if (leaving.length) {
    if (accepted) await recover(store, order, leaving, [6, 7]);
    const finished = new Set(order.completedLFDIs);
    for (const status of [6, 7] as const) {
      const assignedLFDIs = leaving.filter(id => !finished.has(id) && (prior.has(id) || lastStatus !== 4 ? 6 : 7) === status);
      if (!assignedLFDIs.length) continue;
      if (accepted) {
        const update: ControlLifecycleUpdate = {
          connectionId: intent.connectionId, internalEventId, wireMrid: intent.wireMrid,
          assignedLFDIs, kind: status === 6 ? 'cancelled' : 'superseded',
        };
        updates.push(update);
        for (const effect of lifecycleEffects(update)) effects.push(effect);
      }
      const unanswered = assignedLFDIs.filter(id => choices[id] === undefined);
      for (const effect of controlResponseEffects({ ...intent, assignedLFDIs: unanswered }, status, now)) {
        choices[effect.response.endDeviceLFDI] = status;
        responses.push({ ...effect, origin: 'poll' });
      }
    }
    order.removedLFDIs ??= [];
    if (accepted) order.removedLFDIs = [...order.removedLFDIs, ...leaving];
    order.intent = { ...intent, assignedLFDIs: lastStatus >= 2 ? [] : intent.assignedLFDIs.filter(id => !prior.has(id)) };
    if (!accepted && !order.intent.assignedLFDIs.length) order.admissionState = 'withdrawn';
  }
  delete order.pendingRemovalLFDIs;
  await saveHolds(store, order, current => store.completeControlAdmission(current, responses, effects));
  return updates;
}
