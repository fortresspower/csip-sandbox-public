import { claim, domain, latestControlEnd, members, retain, serial, step } from './control-state.js';
import { ControlPoller, type ControlIntent, type ControlLifecycleUpdate } from './controls.js';
import { controlResponseEffects, LifecycleResponder, type LifecycleOutcome } from './lifecycle.js';
import { lifecycleEffects, settle } from './poll-responses.js';
import type { ResourceClient } from './resource-client.js';
import type { AssignmentSnapshot, SessionStore } from './session-store.js';

export interface ControlSink {
  /**
   * Return accepted only after the downstream system has durably admitted the intent.
   * Return terminal-rejected for a permanent policy or capability denial. Throw when the
   * outcome is transient or unknown so the session keeps the intent pending for retry.
   * Calls are at least once and must reconcile idempotently on intent.internalEventId: after
   * an uncertain outcome, another call returns the same durable result without repeating actuation.
   */
  dispatch(intent: ControlIntent): Promise<ControlAdmissionResult>;
  /**
   * Resolve an earlier dispatch whose outcome is unknown without creating new downstream work.
   * Always inspect the original dispatch. Only a not-admitted result permits a new
   * dispatch for the remaining known recipients.
   */
  reconcile(intent: ControlIntent): Promise<ControlReconciliationResult>;
  updateLifecycle(update: ControlLifecycleUpdate): Promise<void>;
}

export type ControlAdmissionResult =
  | { status: 'accepted' }
  | { status: 'terminal-rejected' };

export type ControlReconciliationResult =
  | ControlAdmissionResult
  | { status: 'not-admitted' };

export interface CsipSessionOptions {
  connectionId: string;
  resources: ResourceClient;
  store: SessionStore;
  sink: ControlSink;
  now?: () => number;
}

export interface SessionRunResult {
  /** Controls with conflicting material fields skipped during this poll. */
  rejectedControlMrids?: string[];
  unresolvedLFDIs?: string[];
  delivered: ControlIntent[];
  lifecycleUpdates: ControlLifecycleUpdate[];
  failedDeliveries: number;
  failedLifecycleUpdates: number;
  responses: Awaited<ReturnType<LifecycleResponder['flushResponses']>>;
  pollRates: Array<{ controlListHref: string; seconds: number }>;
}

export class CsipSession {
  readonly #poller: ControlPoller;
  readonly #lifecycle: LifecycleResponder;
  readonly #now: () => number;

  constructor(private readonly options: CsipSessionOptions) {
    this.#poller = new ControlPoller(options);
    this.#lifecycle = new LifecycleResponder(options);
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
  }

  async runOnce(snapshot: AssignmentSnapshot): Promise<SessionRunResult> {
    const { store, sink, connectionId } = this.options;
    const { intents: _, ...polled } = await this.#poller.poll(snapshot);
    const delivered: ControlIntent[] = [];
    let failedDeliveries = 0;
    for (const { internalEventId: id, intent } of await store.listPendingControls()) {
      if (intent.connectionId !== connectionId) continue;
      try {
        const result = await claim(store, 'admit\0' + id, () => this.#admit(id));
        if (result) delivered.push(result);
      } catch { failedDeliveries++; }
    }

    let failedLifecycleUpdates = 0;
    const updates = new Map<string, ControlLifecycleUpdate>();
    const releases = new Map<string, () => void>();
    const pending = new Map((await store.listPendingLifecycleEffects()).map(effect => [effect.id, effect]));
    for (const effect of pending.values()) {
      const { internalEventId: id, kind } = effect.update;
      if (effect.update.connectionId !== connectionId) continue;
      if (!releases.has(id)) releases.set(id, retain(store, id));
      try {
        await claim(store, 'update\0' + effect.id, async () => {
          const update = await step(store, id, async order => {
            if (!order || (await store.loadLifecycleEffect(effect.id))?.sent) return;
            if (effect.update.assignedLFDIs.length > 1) {
              // Split older group effects before acknowledging them. Insertion is idempotent.
              const children = lifecycleEffects(effect.update);
              await store.completeControlAdmission(order, [], children);
              for (const child of children) pending.set(child.id, child);
              await store.saveLifecycleEffect({ ...effect, sent: true });
              return;
            }
            const finished = order.completedLFDIs;
            if (!finished) return effect.update;
            const assignedLFDIs = effect.update.assignedLFDIs.filter(d => !members(finished).has(d));
            return { ...effect.update, assignedLFDIs };
          });
          if (!update) return;
          if (update.assignedLFDIs.length) {
            const key = id + kind;
            const group = updates.get(key) ?? { ...update, assignedLFDIs: [] };
            group.assignedLFDIs.push(...update.assignedLFDIs);
            updates.set(key, group);
            await sink.updateLifecycle(update);
          }
          await serial(store, id, () => store.saveLifecycleEffect({ ...effect, sent: true }));
        });
      } catch { failedLifecycleUpdates++; }
    }
    for (const release of releases.values()) release();
    const responses = await this.flushResponses();
    return { ...polled, delivered, lifecycleUpdates: [...updates.values()], failedDeliveries, failedLifecycleUpdates, responses };
  }

  async #admit(id: string): Promise<ControlIntent | undefined> {
    const { store, sink, connectionId } = this.options;
    const round = () => domain(store).rounds.get(connectionId)!;
    for (;;) {
      const work = await step(store, id, async order => {
        if (!order) return;
        const { intent, admissionState } = order;
        if (admissionState === 'uncertain') return { intent, lookup: true };
        if (admissionState !== 'pending' || round().rejected.has(intent.wireMrid)) return;
        const live = this.#now() < latestControlEnd(intent) && intent.assignedLFDIs.length > 0;
        order.admissionState = live ? 'uncertain' : 'withdrawn';
        await store.saveControl(order);
        if (live) return { intent, lookup: false };
      });
      if (!work) return;
      const { intent, lookup } = work;
      const { status } = lookup ? await sink.reconcile(structuredClone(intent))
        : this.#now() >= latestControlEnd(intent) ? { status: 'not-admitted' as const }
        : await sink.dispatch(structuredClone(intent));
      await step(store, id, async order => {
        if (!order || order.admissionState !== 'uncertain') throw Error('Missing uncertain admission');
        const now = this.#now();
        const provisional = order.provisionalResponses ?? [];
        delete order.provisionalResponses;
        if (status === 'not-admitted') {
          const finished = new Set(order.completedLFDIs);
          for (const d of finished) order.finalStatusByLFDI[d] = null;
          const { canAdmit } = round();
          // A recorded departure is settled even if this round does not include its device.
          const departing = new Set(order.pendingRemovalLFDIs);
          const assignedLFDIs = intent.assignedLFDIs.filter(d => (canAdmit(d) || departing.has(d)) && !finished.has(d));
          order.intent = { ...intent, assignedLFDIs };
          order.admissionState = assignedLFDIs.length && now < latestControlEnd(intent) ? 'pending' : 'withdrawn';
          await settle(store, order, now, provisional.filter(e => finished.has(e.response.endDeviceLFDI)));
        } else if (status === 'accepted') {
          order.admissionState = status;
          await settle(store, order, now, [...controlResponseEffects(intent, 1, now), ...provisional]);
        } else {
          order.admissionState = status;
          order.completedLFDIs = order.completedLFDIs?.filter(d => order.finalStatusByLFDI[d] === null);
          delete order.pendingRemovalLFDIs;
          // A rejection does not decide between finals that are held for manual reconciliation.
          const effects = controlResponseEffects(intent, 252, now)
            .filter(e => order.finalStatusByLFDI[e.response.endDeviceLFDI] !== null);
          for (const effect of effects) order.finalStatusByLFDI[effect.response.endDeviceLFDI] = 252;
          await store.completeControlAdmission(order, effects);
        }
      });
      if (status !== 'not-admitted') return status === 'accepted' ? intent : undefined;
    }
  }

  recordOutcome(internalEventId: string, outcome: LifecycleOutcome, endDeviceLfdi?: string) {
    return this.#lifecycle.recordOutcome(internalEventId, outcome, endDeviceLfdi);
  }

  flushResponses() {
    return this.#lifecycle.flushResponses();
  }
}
