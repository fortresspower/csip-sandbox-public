import { deviceHref, indexEndDevices } from './device-inventory.js';
import { CsipAuthorizationError, CsipProtocolError, CsipRetryableServerError } from './types.js';
import { CsipDiscoveryError, ResourceClient, type EndDeviceFleetSnapshot } from './resource-client.js';
import { isCanonicalLfdi } from './identity.js';
import type { SessionStore, StoredEndDevice } from './session-store.js';
import {
  DEFAULT_WORK_CONCURRENCY,
  mapConcurrent,
  throwIfAborted,
  validateWorkConcurrency,
  type CsipWorkOptions,
} from './concurrency.js';

export interface EndDeviceEnrollmentOptions {
  resources: ResourceClient;
  store: SessionStore;
  /** Maximum simultaneous registration/store operations. Hard-capped at eight. */
  concurrency?: number;
}

export interface EndDeviceFleetReconcileOptions extends CsipWorkOptions {
  snapshot?: EndDeviceFleetSnapshot;
}

interface EnrollmentFailure {
  lFDI: string;
  /** Zero indicates a local inventory failure without an HTTP refusal. */
  status: number;
  reason?: 'unreadable-identity' | 'invalid-link' | 'absent';
}

export interface EndDeviceFleetReconciliation {
  readonly devices: StoredEndDevice[];
  readonly snapshot: EndDeviceFleetSnapshot;
  readonly inventoryChanged: boolean;
  /** Device-specific inventory and creation failures, in target order. */
  readonly failures?: EnrollmentFailure[];
}

export class EndDeviceEnrollment {
  readonly #resources: ResourceClient;
  readonly #store: SessionStore;
  readonly #concurrency: number;
  readonly #inFlight = new Map<string, Promise<StoredEndDevice>>();

  constructor(options: EndDeviceEnrollmentOptions) {
    this.#resources = options.resources;
    this.#store = options.store;
    try {
      this.#concurrency = validateWorkConcurrency(options.concurrency ?? DEFAULT_WORK_CONCURRENCY);
    } catch (error) {
      throw new CsipDiscoveryError((error as Error).message);
    }
  }

  reconcile(deviceCapabilityHref: string, lFDI: string): Promise<StoredEndDevice> {
    let capabilityKey: string;
    try {
      this.#validateTarget(lFDI);
      capabilityKey = this.#resources.canonicalHref(deviceCapabilityHref);
    } catch (error) {
      return Promise.reject(error);
    }
    const key = `${capabilityKey}\0${lFDI}`;
    const existing = this.#inFlight.get(key);
    if (existing) return existing;
    const pending = this.#reconcileMany(deviceCapabilityHref, [lFDI], { single: true })
      .then(({ devices }) => devices[0])
      .finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, pending);
    return pending;
  }

  /**
   * Reconciles a complete fleet with one EndDeviceList walk. Missing registrations are
   * created with bounded concurrency. Conflicts and missing locations share one recovery walk.
   * The returned array contains saved devices and reports device-specific failures in `failures`.
   */
  reconcileMany(
    deviceCapabilityHref: string,
    lFDIs: Iterable<string>,
    options: CsipWorkOptions = {},
  ): Promise<StoredEndDevice[] & Pick<EndDeviceFleetReconciliation, 'failures'>> {
    let targets: string[];
    try {
      this.#resources.canonicalHref(deviceCapabilityHref);
      targets = this.#validateTargets(lFDIs);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#reconcileMany(deviceCapabilityHref, targets, options).then(({ devices, failures }) =>
      failures ? Object.assign(devices, { failures }) : devices);
  }

  /** Reconciles against an explicit per-round snapshot and returns the authoritative post-write inventory. */
  async reconcileFleet(
    deviceCapabilityHref: string,
    lFDIs: Iterable<string>,
    options: EndDeviceFleetReconcileOptions = {},
  ): Promise<EndDeviceFleetReconciliation> {
    const targets = this.#validateTargets(lFDIs);
    const snapshot = options.snapshot
      ? this.#resources.requireEndDeviceFleet(deviceCapabilityHref, options.snapshot)
      : await this.#resources.endDeviceFleet(deviceCapabilityHref);
    const result = await this.#reconcileMany(deviceCapabilityHref, targets, options, snapshot);
    return { ...result, snapshot: result.snapshot ?? snapshot };
  }

  async remove(lFDI: string): Promise<void> {
    this.#validateTarget(lFDI);
    const stored = await this.#store.loadEndDevice(lFDI);
    if (!stored) return;
    await this.#store.saveEndDevice({ ...stored, eligible: false });
    try {
      await this.#resources.deleteEndDevice(stored.href);
    } catch (error) {
      if (!(error instanceof CsipProtocolError) || error.status !== 404) throw error;
    }
    await this.#store.removeEndDevice(lFDI);
  }

  async #reconcileMany(
    deviceCapabilityHref: string,
    lFDIs: readonly string[],
    options: CsipWorkOptions & { single?: boolean },
    snapshot?: EndDeviceFleetSnapshot,
  ): Promise<Omit<EndDeviceFleetReconciliation, 'snapshot'> & { snapshot?: EndDeviceFleetSnapshot }> {
    throwIfAborted(options.signal);
    const deviceListHref = snapshot?.endDeviceListHref ?? await this.#deviceListHref(deviceCapabilityHref);
    const inventory = indexEndDevices(this.#resources, snapshot?.endDevices ?? await this.#resources.endDevices(deviceListHref));
    const hrefs = new Map<string, string>();
    const failures = new Map<string, EnrollmentFailure>();
    const missing: string[] = [];
    const conflicts = new Set<string>();
    let needsLookup = false;
    const inspect = (list: typeof inventory, refreshed: boolean) => {
      for (const lFDI of lFDIs) {
        const result = list.classify(lFDI);
        if (typeof result !== 'string') {
          failures.delete(lFDI);
          hrefs.set(lFDI, result.href!);
          continue;
        }
        hrefs.delete(lFDI);
        if (result === 'gone' && !refreshed) missing.push(lFDI);
        else if (options.single) throw new CsipDiscoveryError(`Cannot confirm registration for ${lFDI}: ${result}`);
        else if (result !== 'gone') failures.set(lFDI, { lFDI, status: 0, reason: result });
        else if (conflicts.has(lFDI)) failures.set(lFDI, { lFDI, status: 409 });
        else if (!failures.has(lFDI)) failures.set(lFDI, { lFDI, status: 0, reason: 'absent' });
      }
    };
    inspect(inventory, false);

    await mapConcurrent(missing, this.#concurrency, async (lFDI) => {
      try {
        const response = await this.#resources.createEndDevice(deviceListHref, lFDI);
        const { status } = response;
        const location = response.headers.location;
        if (status >= 200 && status < 300 && !location?.trim()) {
          needsLookup = true;
          failures.set(lFDI, { lFDI, status });
          return;
        }
        if (status !== 200 && status !== 201) {
          const message = `EndDevice registration returned unexpected status ${status}`;
          if (options.single) throw new CsipDiscoveryError(message);
          throw new CsipProtocolError(message, status);
        }
        try {
          deviceHref(this.#resources, location);
          hrefs.set(lFDI, location);
        } catch (error) {
          if (options.single) throw error;
          needsLookup = true;
          failures.set(lFDI, { lFDI, status: 0, reason: 'invalid-link' });
        }
      } catch (error) {
        if (!(error instanceof CsipProtocolError || error instanceof CsipAuthorizationError
          || error instanceof CsipRetryableServerError)) throw error;
        const { status } = error;
        if (status === 409) conflicts.add(lFDI);
        else if (!options.single && status !== undefined && status >= 400 && status < 500 && status !== 408) {
          failures.set(lFDI, { lFDI, status });
        } else throw error;
      }
    }, options.signal);
    const wrote = missing.some(id => hrefs.has(id));
    let refreshed: EndDeviceFleetSnapshot | undefined;
    if (wrote || conflicts.size || needsLookup) {
      await this.#resources.invalidate(deviceListHref);
      if (snapshot) refreshed = await this.#resources.endDeviceFleet(deviceCapabilityHref);
      if (refreshed || conflicts.size || needsLookup) {
        const devices = refreshed?.endDevices ?? await this.#resources.endDevices(deviceListHref);
        inspect(indexEndDevices(this.#resources, devices), true);
      }
    }
    const devices: StoredEndDevice[] = [];
    const orderedFailures: EnrollmentFailure[] = [];
    for (const lFDI of lFDIs) {
      const failure = failures.get(lFDI);
      if (failure) orderedFailures.push(failure);
      else devices.push({ lFDI, href: hrefs.get(lFDI)!, eligible: true });
    }
    if (devices.length) await this.#store.saveEndDevices(devices);
    const inventoryChanged = wrote || missing.some(id => hrefs.has(id));
    return {
      devices, inventoryChanged,
      snapshot: refreshed,
      ...(orderedFailures.length ? { failures: orderedFailures } : {}),
    };
  }

  async #deviceListHref(deviceCapabilityHref: string): Promise<string> {
    const capability = await this.#resources.deviceCapability(deviceCapabilityHref);
    if (!capability.EndDeviceListLink) {
      throw new CsipDiscoveryError('DeviceCapability does not provide EndDeviceListLink');
    }
    return capability.EndDeviceListLink;
  }

  #validateTarget(lFDI: string): void {
    if (!isCanonicalLfdi(lFDI)) {
      throw new CsipDiscoveryError('EndDevice LFDI must be 40 lowercase hexadecimal characters');
    }
  }

  #validateTargets(lFDIs: Iterable<string>): string[] {
    const seen = new Set<string>();
    for (const lFDI of lFDIs) {
      this.#validateTarget(lFDI);
      if (seen.has(lFDI)) throw new CsipDiscoveryError(`EndDevice reconciliation contains duplicate LFDI ${lFDI}`);
      seen.add(lFDI);
    }
    return [...seen];
  }
}
