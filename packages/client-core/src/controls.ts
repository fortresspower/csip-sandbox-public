import { createHash } from 'node:crypto';
import { domain, latestControlEnd, members, serial, step, type Order } from './control-state.js';
import { settle } from './poll-responses.js';
import { deviceHref } from './device-inventory.js';
import { isCanonicalLfdi } from './identity.js';
import { CsipDiscoveryError, ResourceClient } from './resource-client.js';
import {
  controlAdmissionState,
  type AssignmentSnapshot,
  type SessionStore,
} from './session-store.js';
import type { CsipDerControl, CsipDerControlBase } from './wire-types.js';

export interface ControlIntent {
  family: 'csip';
  connectionId: string;
  internalEventId: string;
  wireMrid: string;
  programMrid: string;
  programPrimacy: number;
  assignedLFDIs: string[];
  replyTo?: string;
  responseRequired: string;
  creationTime: number;
  eventStatus: number;
  interval: { start: number; duration: number };
  randomizeStart?: number;
  randomizeDuration?: number;
  control: CsipDerControlBase;
}

export interface ControlLifecycleUpdate {
  connectionId: string;
  internalEventId: string;
  wireMrid: string;
  assignedLFDIs: string[];
  kind: 'cancelled' | 'superseded';
}

export interface ControlPollResult {
  /** Controls with conflicting material fields skipped during this poll. */
  rejectedControlMrids?: string[];
  unresolvedLFDIs?: string[];
  intents: ControlIntent[];
  lifecycleUpdates: ControlLifecycleUpdate[];
  pollRates: Array<{ controlListHref: string; seconds: number }>;
}

export class ControlRevisionError extends CsipDiscoveryError {
  constructor(wireMrid: string) {
    super(`control ${wireMrid} changed material fields without a new mRID`);
    this.name = 'ControlRevisionError';
  }
}

interface ProgramRoute {
  mRID: string;
  primacy: number;
  controlListHref: string;
  listPollRate?: number;
  assignedLFDIs: string[];
}

export function deriveInternalEventId(connectionId: string, wireMrid: string): string {
  if (!connectionId || !wireMrid || connectionId.includes('\0') || wireMrid.includes('\0')) {
    throw new CsipDiscoveryError('connection ID and control mRID must be non-empty and must not contain NUL');
  }
  return `csip-${createHash('sha256')
    .update('fortress:csip:control:v1')
    .update('\0')
    .update(connectionId)
    .update('\0')
    .update(wireMrid)
    .digest('hex')}`;
}

function materialFingerprint(route: ProgramRoute, control: CsipDerControl, programPrimacy?: number): string {
  return createHash('sha256').update(JSON.stringify({
    programMrid: route.mRID,
    programPrimacy,
    wireMrid: control.mRID,
    creationTime: control.creationTime,
    interval: control.interval,
    randomizeStart: programPrimacy === undefined ? control.randomizeStart || undefined : undefined,
    randomizeDuration: programPrimacy === undefined ? control.randomizeDuration || undefined : undefined,
    control: control.DERControlBase,
    replyTo: control.replyTo ?? null,
    responseRequired: control.responseRequired,
  })).digest('hex');
}

function routes(snapshot: AssignmentSnapshot): ProgramRoute[] {
  if (!snapshot.valid) throw new CsipDiscoveryError('cannot poll controls from an invalid assignment snapshot');
  const grouped = new Map<string, ProgramRoute>();
  const seen = new Set<string>();
  for (const device of snapshot.devices) {
    if (!isCanonicalLfdi(device.lFDI)) {
      throw new CsipDiscoveryError(`assignment snapshot contains invalid LFDI ${device.lFDI}`);
    }
    if (seen.has(device.lFDI)) throw new CsipDiscoveryError('assignment snapshot contains duplicate LFDI');
    seen.add(device.lFDI);
    if (device.unresolved !== undefined) continue;
    for (const program of device.programs) {
      if (!program.controlListHref) continue;
      if (!Number.isSafeInteger(program.primacy) || program.primacy < 0 || program.primacy > 255) {
        throw new CsipDiscoveryError(`DERProgram ${program.mRID} has invalid primacy`);
      }
      const key = `${program.mRID}\0${program.primacy}\0${program.controlListHref}`;
      const route = grouped.get(key) ?? {
        mRID: program.mRID,
        primacy: program.primacy,
        controlListHref: program.controlListHref,
        listPollRate: program.listPollRate,
        assignedLFDIs: [],
      };
      if (route.assignedLFDIs.at(-1) !== device.lFDI) route.assignedLFDIs.push(device.lFDI);
      grouped.set(key, route);
    }
  }
  return [...grouped.values()];
}

export interface ControlPollerOptions {
  connectionId: string;
  resources: ResourceClient;
  store: SessionStore;
  now?: () => number;
}

export class ControlPoller {
  constructor(private readonly options: ControlPollerOptions) {}

  poll(snapshot: AssignmentSnapshot): Promise<ControlPollResult> {
    const { store, connectionId } = this.options;
    return serial(store, 'poll\0' + connectionId, () => this.#poll(snapshot));
  }

  async #poll(snapshot: AssignmentSnapshot): Promise<ControlPollResult> {
    const { store, resources, connectionId, now = () => Math.floor(Date.now() / 1000) } = this.options;
    const intents: ControlIntent[] = [];
    const lifecycleUpdates: ControlLifecycleUpdate[] = [];
    const pollRates: ControlPollResult['pollRates'] = [];
    const rejected = new Set<string>();
    const events = new Map<string, {
      control: CsipDerControl;
      route: ProgramRoute;
      fingerprint: string;
      priorities: Map<string, number>;
    }>();
    const outside = outsideInventory(snapshot);
    const ineligible = new Set(snapshot.devices.filter(d => d.eligible === false).map(d => d.lFDI));
    const canAdmit = (id: string) => !outside(id) && !ineligible.has(id);
    const unresolved = new Set(snapshot.devices.filter(d => d.unresolved !== undefined).map(d => d.lFDI));
    const programs = routes(snapshot);
    type List = Awaited<ReturnType<ResourceClient['derControls']>>;
    const lists = new Map<string, List | undefined>();
    const readable = new Map<ProgramRoute, List>();
    const retained = new Map<string, string[]>();
    for (const device of snapshot.devices) {
      if (device.unresolved === undefined || !canAdmit(device.lFDI)) continue;
      for (const program of device.lastProgramMrids ?? []) {
        if (!retained.has(program)) retained.set(program, []);
        retained.get(program)!.push(device.lFDI);
      }
    }
    for (const route of programs) {
      let href: string;
      try { href = deviceHref(resources, route.controlListHref); }
      catch {
        for (const id of route.assignedLFDIs) unresolved.add(id);
        continue;
      }
      if (!lists.has(href)) {
        try {
          const list = await resources.derControls(route.controlListHref);
          for (const control of list.items) this.#validate(control);
          lists.set(href, list);
        } catch {
          lists.set(href, undefined);
        }
      }
      const list = lists.get(href);
      if (list) readable.set(route, list);
      else for (const id of route.assignedLFDIs) unresolved.add(id);
    }
    for (const [route, list] of readable) {
      const assigned = [...route.assignedLFDIs, ...retained.get(route.mRID) ?? []];
      // DERProgramList supplies the function set rate. Honor explicit rates on older control lists.
      const seconds = list.pollRate ?? route.listPollRate;
      if (seconds !== undefined) pollRates.push({ controlListHref: route.controlListHref, seconds });
      for (const control of list.items) {
        const eventId = deriveInternalEventId(connectionId, control.mRID);
        const fingerprint = materialFingerprint(route, control);
        const event = events.get(eventId) ?? {
          control, route, fingerprint, priorities: new Map<string, number>(),
        };
        if (event.fingerprint !== fingerprint) {
          rejected.add(control.mRID);
          continue;
        }
        // A terminal status on any copy takes precedence over an active copy.
        if (control.EventStatus.currentStatus > event.control.EventStatus.currentStatus) event.control = control;
        for (const id of assigned) {
          event.priorities.set(id, Math.min(event.priorities.get(id) ?? route.primacy, route.primacy));
        }
        events.set(eventId, event);
      }
    }
    const assignments = new Map(snapshot.devices.map(d => [d.lFDI, new Set(d.programs.map(p => p.mRID))]));
    const ids = new Set(events.keys());
    for (const record of await store.listControls()) {
      const { internalEventId: id, intent } = record;
      if (intent.connectionId !== connectionId) continue;
      const event = events.get(id);
      if (event && (record.materialFingerprint !== materialFingerprint(event.route, event.control, intent.programPrimacy)
        || (record.randomizationKnown && ((intent.randomizeStart ?? 0) !== (event.control.randomizeStart ?? 0)
          || (intent.randomizeDuration ?? 0) !== (event.control.randomizeDuration ?? 0))))) {
        rejected.add(event.control.mRID);
      }
      const state = controlAdmissionState(record);
      const completed = state === 'accepted' && record.completedLFDIs
        && intent.assignedLFDIs.every(d => members(record.completedLFDIs!).has(d));
      if (record.lastStatus >= 2 || state === 'withdrawn' || state === 'terminal-rejected' || completed) ids.delete(id);
      else ids.add(id);
    }
    for (const eventId of ids) {
      const event = events.get(eventId);
      if (event && rejected.has(event.control.mRID)) continue;
      await step(store, eventId, async existing => {
        const status = event?.control.EventStatus.currentStatus;
        if (existing) {
          const { intent, admissionState: state } = existing;
          if (existing.lastStatus >= 2 || state === 'withdrawn' || state === 'terminal-rejected') return;
          const pending = state === 'pending';
          const time = now();
          const ended = time >= latestControlEnd(intent);
          const extended = !pending && time >= intent.interval.start + intent.interval.duration;
          const narrowed = pending && intent.assignedLFDIs.some(id => !canAdmit(id));
          const ids = narrowed ? intent.assignedLFDIs.filter(canAdmit) : intent.assignedLFDIs;
          const prior = new Set(existing.pendingRemovalLFDIs);
          const finished = new Set(existing.completedLFDIs);
          const terminal = status !== undefined && status >= 2;
          const removed = new Set(ids.filter(id => {
            if (finished.has(id)) return false;
            if (prior.has(id)) return true;
            if (terminal || ended || unresolved.has(id) || outside(id)) return false;
            return extended ? !assignments.get(id)?.has(intent.programMrid) : !event?.priorities.has(id);
          }));
          const allRemoved = removed.size > 0 && ids.every(id => finished.has(id) || removed.has(id));
          const last = allRemoved ? 2 : status ?? existing.lastStatus;
          const expired = pending && (ended || !ids.length);
          if (!expired && !narrowed && last === existing.lastStatus
            && [...prior].every(id => removed.has(id)) && [...removed].every(id => prior.has(id))) return;
          existing.lastStatus = last;
          if (narrowed) existing.intent = { ...intent, assignedLFDIs: ids };
          if (removed.size) existing.pendingRemovalLFDIs = [...removed];
          else delete existing.pendingRemovalLFDIs;
          if (expired) existing.admissionState = 'withdrawn';
          if (state === 'uncertain' || (!terminal && !removed.size)) await store.saveControl(existing);
          else lifecycleUpdates.push(...await settle(store, existing, time));
          return;
        }
        if (!event) return;
        const { control, route, priorities } = event;
        // Observation of an existing order does not authorize a new handover.
        for (const id of priorities.keys()) if (!canAdmit(id)) priorities.delete(id);
        if (!priorities.size && control.EventStatus.currentStatus < 2) return;
        let programPrimacy = priorities.size ? 255 : route.primacy;
        for (const priority of priorities.values()) programPrimacy = Math.min(programPrimacy, priority);
        const intent: ControlIntent = {
          family: 'csip',
          connectionId,
          internalEventId: eventId,
          wireMrid: control.mRID,
          programMrid: route.mRID,
          programPrimacy,
          assignedLFDIs: [...priorities.keys()],
          ...(control.replyTo ? { replyTo: control.replyTo } : {}),
          responseRequired: control.responseRequired,
          creationTime: control.creationTime,
          eventStatus: control.EventStatus.currentStatus,
          interval: { ...control.interval },
          ...(control.randomizeStart !== undefined ? { randomizeStart: control.randomizeStart } : {}),
          ...(control.randomizeDuration !== undefined ? { randomizeDuration: control.randomizeDuration } : {}),
          control: { ...control.DERControlBase },
        };
        const live = intent.eventStatus < 2 && now() < latestControlEnd(intent);
        const stored: Order = {
          internalEventId: eventId, materialFingerprint: materialFingerprint(route, control, programPrimacy),
          randomizationKnown: true, lastStatus: intent.eventStatus,
          intent, admissionState: live ? 'pending' : 'withdrawn', finalStatusByLFDI: {},
        };
        await store.saveControl(stored);
        if (live) intents.push(intent);
      });
    }
    domain(store).rounds.set(connectionId, { canAdmit, rejected });
    return {
      intents: intents.filter(intent => now() < latestControlEnd(intent)), lifecycleUpdates, pollRates,
      ...(rejected.size ? { rejectedControlMrids: [...rejected] } : {}),
      ...(unresolved.size ? { unresolvedLFDIs: [...unresolved] } : {}),
    };
  }

  #validate(control: CsipDerControl): void {
    const { resources } = this.options;
    const { opModVoltVar, opModVoltWatt } = control.DERControlBase;
    if (opModVoltVar) resources.canonicalHref(opModVoltVar);
    if (opModVoltWatt) resources.canonicalHref(opModVoltWatt);
    if (control.href) resources.canonicalHref(control.href);
    if (control.replyTo) resources.canonicalHref(control.replyTo);
    const responseFlags = Number.parseInt(control.responseRequired, 16);
    if ((responseFlags & ~0x07) !== 0) {
      throw new CsipDiscoveryError(`control ${control.mRID} uses reserved responseRequired bits`);
    }
    if (responseFlags !== 0) {
      if (!control.replyTo) throw new CsipDiscoveryError(`control ${control.mRID} requests a response without replyTo`);
    }
    if (!Number.isSafeInteger(control.EventStatus.currentStatus)
      || control.EventStatus.currentStatus < 0
      || control.EventStatus.currentStatus > 4) {
      throw new CsipDiscoveryError(`control ${control.mRID} has invalid EventStatus.currentStatus`);
    }
    if (!Number.isSafeInteger(control.creationTime)
      || !Number.isSafeInteger(control.interval.start)
      || !Number.isSafeInteger(control.interval.duration)
      || !Number.isSafeInteger(control.randomizeStart ?? 0)
      || !Number.isSafeInteger(control.randomizeDuration ?? 0)
      || control.interval.duration < 0) {
      throw new CsipDiscoveryError(`control ${control.mRID} has invalid event timing`);
    }
  }
}

function outsideInventory(snapshot: AssignmentSnapshot) {
  const unknown = new Set(snapshot.unknownLFDIs);
  const known = snapshot.goneLFDIs && new Set([...snapshot.goneLFDIs, ...snapshot.devices.map(d => d.lFDI)]);
  return (id: string) => known ? !known.has(id) : unknown.has(id);
}
