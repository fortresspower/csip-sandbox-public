import { indexEndDevices } from './device-inventory.js';
import { latestControlEnd } from './control-state.js';
import { CsipDiscoveryError, ResourceClient, type EndDeviceFleetSnapshot } from './resource-client.js';
import { isCanonicalLfdi } from './identity.js';
import {
  controlAdmissionState,
  type AssignedProgram,
  type AssignmentSnapshot,
  type DeviceAssignment,
  type SessionStore,
} from './session-store.js';
import {
  DEFAULT_WORK_CONCURRENCY,
  mapConcurrent,
  throwIfAborted,
  validateWorkConcurrency,
  type CsipWorkOptions,
} from './concurrency.js';

export interface AssignmentDiscoveryOptions {
  resources: ResourceClient;
  onBranch?: (lfdi: string, paths: (string | undefined)[]) => void;
  store: SessionStore;
  /** Overrides resources.aggregatorLfdi with the client certificate's canonical lowercase LFDI. */
  aggregatorLfdi?: string;
  maxResources?: number;
  /** Maximum simultaneous nested resource reads. Hard-capped at eight. */
  concurrency?: number;
  /** Clock used to decide whether an accepted control still needs assignment observation. */
  now?: () => number;
}

export interface AssignmentReconcileOptions extends CsipWorkOptions {
  snapshot?: EndDeviceFleetSnapshot;
}

export const DEFAULT_MAX_ASSIGNMENT_RESOURCES = 500_000;

function previousPrograms(snapshot?: AssignmentSnapshot): Record<string, string[]> {
  return snapshot?.lastProgramsByLFDI ?? Object.fromEntries((snapshot?.devices ?? []).map(device => [
    device.lFDI, device.lastProgramMrids ?? device.programs.map(program => program.mRID),
  ]));
}

export class AssignmentDiscovery {
  readonly #onBranch?: AssignmentDiscoveryOptions['onBranch'];
  readonly #resources: ResourceClient;
  readonly #store: SessionStore;
  readonly #aggregatorLfdi?: string;
  readonly #maxResources: number;
  readonly #concurrency: number;
  readonly #now: () => number;

  constructor(options: AssignmentDiscoveryOptions) {
    this.#onBranch = options.onBranch;
    this.#resources = options.resources;
    this.#store = options.store;
    const aggregatorLfdi = options.aggregatorLfdi ?? options.resources.aggregatorLfdi;
    if (aggregatorLfdi !== undefined) {
      if (!isCanonicalLfdi(aggregatorLfdi)) {
        throw new CsipDiscoveryError(`aggregator LFDI is invalid: ${aggregatorLfdi}`);
      }
      this.#aggregatorLfdi = aggregatorLfdi;
    }
    this.#maxResources = options.maxResources ?? DEFAULT_MAX_ASSIGNMENT_RESOURCES;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    if (!Number.isSafeInteger(this.#maxResources) || this.#maxResources <= 0) {
      throw new CsipDiscoveryError('maxResources must be a positive safe integer');
    }
    try {
      this.#concurrency = validateWorkConcurrency(options.concurrency ?? DEFAULT_WORK_CONCURRENCY);
    } catch (error) {
      throw new CsipDiscoveryError((error as Error).message);
    }
  }

  async reconcile(
    deviceCapabilityHref: string,
    knownLFDIs: ReadonlySet<string>,
    eligibleLFDIs: ReadonlySet<string> = knownLFDIs,
    options: AssignmentReconcileOptions = {},
  ): Promise<AssignmentSnapshot> {
    try {
      const snapshot = await this.#discover(deviceCapabilityHref, knownLFDIs, eligibleLFDIs, options);
      await this.#store.saveAssignmentSnapshot(snapshot);
      return snapshot;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const lastProgramsByLFDI = previousPrograms(await this.#store.loadAssignmentSnapshot());
      await this.#store.saveAssignmentSnapshot({ valid: false, devices: [], error: message, lastProgramsByLFDI });
      if (error instanceof CsipDiscoveryError) throw error;
      throw new CsipDiscoveryError(`assignment discovery failed closed: ${message}`);
    }
  }

  async #discover(
    deviceCapabilityHref: string,
    knownLFDIs: ReadonlySet<string>,
    eligibleLFDIs: ReadonlySet<string>,
    options: AssignmentReconcileOptions,
  ): Promise<AssignmentSnapshot> {
    throwIfAborted(options.signal);
    for (const lFDI of knownLFDIs) {
      if (!isCanonicalLfdi(lFDI)) throw new CsipDiscoveryError(`known registration LFDI is invalid: ${lFDI}`);
    }
    for (const lFDI of eligibleLFDIs) {
      if (!knownLFDIs.has(lFDI)) {
        throw new CsipDiscoveryError(`eligible LFDI is not a known registration: ${lFDI}`);
      }
    }
    const assignmentReadLFDIs = new Set(eligibleLFDIs);
    const now = this.#now();
    const controls = await this.#store.listControls();
    for (const control of controls) {
      const admissionState = controlAdmissionState(control);
      const active = control.lastStatus === 0 || control.lastStatus === 1;
      const end = latestControlEnd(control.intent);
      if ((admissionState !== 'accepted' && admissionState !== 'uncertain') || !active || now >= end) continue;
      for (const lFDI of control.intent.assignedLFDIs) {
        if (knownLFDIs.has(lFDI)) assignmentReadLFDIs.add(lFDI);
      }
    }
    let resourceCount = 0;
    const consume = (count: number): void => {
      resourceCount += count;
      if (resourceCount > this.#maxResources) {
        throw new CsipDiscoveryError(`resource graph exceeded the ${this.#maxResources}-resource limit`);
      }
    };

    consume(1);
    const fleet = options.snapshot
      ? this.#resources.requireEndDeviceFleet(deviceCapabilityHref, options.snapshot)
      : await this.#resources.endDeviceFleet(deviceCapabilityHref);
    const endDevices = fleet.endDevices;
    consume(endDevices.length);
    const unknownLFDIs: string[] = [];
    const { byLfdi, invalidLFDIs, classify } = indexEndDevices(this.#resources, endDevices);
    const selectedDevices = [];
    for (const lFDI of byLfdi.keys()) {
      if (knownLFDIs.has(lFDI)) selectedDevices.push(lFDI);
      else if (lFDI !== this.#aggregatorLfdi) unknownLFDIs.push(lFDI);
    }

    const assignmentReads = new Map<string, Promise<Awaited<ReturnType<ResourceClient['functionSetAssignments']>>>>();
    const programReads = new Map<string, Promise<Awaited<ReturnType<ResourceClient['derPrograms']>>>>();
    const readAssignments = (href: string): Promise<Awaited<ReturnType<ResourceClient['functionSetAssignments']>>> => {
      const canonical = this.#resources.canonicalHref(href);
      let pending = assignmentReads.get(canonical);
      if (!pending) {
        pending = this.#resources.functionSetAssignments(href).then((assignments) => {
          consume(assignments.length);
          return assignments;
        });
        assignmentReads.set(canonical, pending);
      }
      return pending;
    };
    const readPrograms = (href: string): Promise<Awaited<ReturnType<ResourceClient['derPrograms']>>> => {
      const canonical = this.#resources.canonicalHref(href);
      let pending = programReads.get(canonical);
      if (!pending) {
        pending = this.#resources.derPrograms(href).then((programs) => {
          consume(programs.length);
          return programs;
        });
        programReads.set(canonical, pending);
      }
      return pending;
    };

    const devices = await mapConcurrent(selectedDevices, this.#concurrency, async (lFDI): Promise<DeviceAssignment> => {
      throwIfAborted(options.signal);
      const device = classify(lFDI);
      if (typeof device === 'string') return { lFDI, programs: [], unresolved: device };
      const programs: AssignedProgram[] = [];
      const paths = this.#onBranch && [device.href, device.FunctionSetAssignmentsListLink];
      try {
        if (assignmentReadLFDIs.has(lFDI) && device.FunctionSetAssignmentsListLink) {
          const assignments = await readAssignments(device.FunctionSetAssignmentsListLink);
          for (const item of assignments) paths?.push(item.href, item.DERProgramListLink);
          for (const assignment of assignments) {
            throwIfAborted(options.signal);
            if (assignment.href) this.#resources.canonicalHref(assignment.href);
            if (!assignment.DERProgramListLink) continue;
            const assignedPrograms = await readPrograms(assignment.DERProgramListLink);
            for (const program of assignedPrograms) {
              if (!Number.isSafeInteger(program.primacy) || program.primacy < 0 || program.primacy > 255) {
                throw new CsipDiscoveryError(`DERProgram ${program.mRID} has invalid primacy`);
              }
              if (program.href) this.#resources.canonicalHref(program.href);
              if (program.DERControlListLink) this.#resources.canonicalHref(program.DERControlListLink);
              if (program.DefaultDERControlLink) this.#resources.canonicalHref(program.DefaultDERControlLink);
              paths?.push(program.href, program.DERControlListLink, program.DefaultDERControlLink);
              programs.push({
                ...(program.DefaultDERControlLink ? { defaultControlHref: program.DefaultDERControlLink } : {}),
                mRID: program.mRID,
                ...(program.href ? { href: program.href } : {}),
                primacy: program.primacy,
                controlListHref: program.DERControlListLink ?? '',
                ...(program.listPollRate !== undefined ? { listPollRate: program.listPollRate } : {}),
                functionSetAssignmentMrid: assignment.mRID,
                ...(assignment.href ? { functionSetAssignmentHref: assignment.href } : {}),
              });
            }
          }
        }
      } catch (error) {
        throwIfAborted(options.signal);
        if (resourceCount > this.#maxResources) throw error;
        return { lFDI, programs: [], unresolved: error instanceof Error ? error.message : String(error) };
      } finally { if (paths) this.#onBranch?.(lFDI, paths); }
      return {
        lFDI,
        ...(device.href ? { href: device.href } : {}),
        programs,
      };
    }, options.signal);
    const goneLFDIs: string[] = [];
    for (const lFDI of knownLFDIs) {
      if (byLfdi.has(lFDI)) continue;
      if (classify(lFDI) === 'gone') goneLFDIs.push(lFDI);
      else devices.push({ lFDI, programs: [], unresolved: 'Unreadable EndDevice identity' });
    }
    for (const device of devices) {
      if (!eligibleLFDIs.has(device.lFDI)) device.eligible = false;
    }
    if (devices.some(device => device.unresolved !== undefined)) {
      const known = previousPrograms(await this.#store.loadAssignmentSnapshot());
      for (const device of devices) {
        if (device.unresolved !== undefined) device.lastProgramMrids = known[device.lFDI] ?? [];
      }
    }
    return {
      valid: true, devices,
      ...(goneLFDIs.length || controls.length ? { goneLFDIs } : {}),
      ...(unknownLFDIs.length ? { unknownLFDIs } : {}),
      ...(invalidLFDIs.length ? { invalidLFDIs } : {}),
    };
  }
}
