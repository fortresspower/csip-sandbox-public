import { deviceHref, indexEndDevices } from './device-inventory.js';
import { createHash } from 'node:crypto';
import {
  checkedReadingValue,
  Uom,
} from '@fortress-csip/protocol';
import { CsipError, CsipProtocolError } from './types.js';
import { isCanonicalLfdi, tryNormalizeLfdi } from './identity.js';
import { CsipDiscoveryError, ResourceClient, type EndDeviceFleetSnapshot } from './resource-client.js';
import type {
  TelemetryMeterField,
  TelemetryProfile,
  TelemetryPublishResult,
  TelemetryQuarantineEntry,
  TelemetryReadingRoute,
  TelemetrySample,
  TelemetrySource,
} from './telemetry-types.js';
import type {
  CsipDerCapability,
  CsipDerStatus,
  CsipDerStatusEncoding,
  CsipMirrorMeterReading,
  CsipMirrorUsagePoint,
  CsipReadingType,
} from './wire-types.js';
import {
  mapConcurrent,
  throwIfAborted,
  type CsipWorkOptions,
} from './concurrency.js';

export const MIN_TELEMETRY_INTERVAL_SECONDS = 300;
export const DEFAULT_MAX_TELEMETRY_PROFILES = 100_000;
export const DEFAULT_TELEMETRY_WORK_BATCH_SIZE = 500;
export const DEFAULT_MAX_TELEMETRY_QUEUE = 2_000;
export const DEFAULT_TELEMETRY_CONCURRENCY = 32;
export const MAX_TELEMETRY_CONCURRENCY = 32;
const MAX_JOBS_PER_PROFILE = 4;
/** DERStatus, DERCapability, extensions and one job per registered reading route. */
const MAX_JOBS_PER_ROUTED_PROFILE = 7;

const TELEMETRY_METER_FIELDS: readonly TelemetryMeterField[] = ['activePowerW', 'reactivePowerVar', 'frequencyHz', 'voltageV'];

/** Reading types registered per device. Values are sent as integers scaled by powerOfTenMultiplier. */
const READING_DEFINITIONS: Readonly<Record<TelemetryMeterField, { description: string; readingType: CsipReadingType }>> = {
  activePowerW: { description: 'Active power', readingType: { uom: Uom.W, dataQualifier: 12, powerOfTenMultiplier: 0 } },
  reactivePowerVar: { description: 'Reactive power', readingType: { uom: Uom.var, dataQualifier: 12, powerOfTenMultiplier: 0 } },
  frequencyHz: { description: 'Frequency', readingType: { uom: Uom.Hz, dataQualifier: 12, powerOfTenMultiplier: -2 } },
  voltageV: {
    description: 'Phase A-to-neutral voltage',
    // PhaseCode 129 is phase A to neutral.
    readingType: { uom: Uom.Voltage, dataQualifier: 12, phase: 129, powerOfTenMultiplier: -1 },
  },
};

type TelemetryJob =
  | { id: string; lFDI: string; timestamp: number; kind: 'mup'; href: string; payload: CsipMirrorUsagePoint }
  | { id: string; lFDI: string; timestamp: number; kind: 'reading'; href: string; payload: CsipMirrorMeterReading }
  | {
    id: string; lFDI: string; timestamp: number; kind: 'status'; href: string; payload: CsipDerStatus;
    encoding: CsipDerStatusEncoding;
  }
  | { id: string; lFDI: string; timestamp: number; kind: 'capability'; href: string; payload: CsipDerCapability };

interface TelemetryLanes {
  standard: boolean;
  extensions: boolean;
  readings: ReadonlySet<TelemetryMeterField>;
}

/** A route change can invalidate pending readings for either the device or a reassigned Location. */
interface ActiveReadingRoutes {
  lFDIs: ReadonlySet<string>;
  hrefs: ReadonlySet<string>;
  routes: ReadonlySet<string>;
}

/** Stable, schema-valid (HexBinary128) mRIDs for one device's reading type. */
export function telemetryReadingIdentity(
  lFDI: string,
  field: TelemetryMeterField,
): { usagePointMrid: string; readingMrid: string } {
  if (!isCanonicalLfdi(lFDI)) throw new CsipDiscoveryError(`eligible telemetry LFDI is invalid: ${lFDI}`);
  const mrid = (part: string): string => createHash('sha256')
    .update(`csip-reading-route\0${lFDI}\0${field}\0${part}`)
    .digest('hex')
    .slice(0, 32)
    .toUpperCase();
  return { usagePointMrid: mrid('usage-point'), readingMrid: mrid('reading') };
}

interface TelemetryDrainOutcome {
  result: TelemetryPublishResult;
  attempted: Set<string>;
}

export interface TelemetryPublisherOptions {
  resources: ResourceClient;
  source: TelemetrySource;
  now?: () => number;
  maxQueue?: number;
  maxProfiles?: number;
  /** Maximum simultaneous source reads, DER discovery reads, or sends. Hard-capped at 32. */
  concurrency?: number;
  /** Profiles materialized between queue drains. Hard-capped at 500. */
  workBatchSize?: number;
  /** Disable only for compatibility tests; production runDue calls stagger startup work. */
  staggerInitialRun?: boolean;
}

export interface TelemetryDiscoveryOptions extends CsipWorkOptions {
  snapshot?: EndDeviceFleetSnapshot;
  /**
   * Register one MirrorUsagePoint per device and reading type (W, var, Hz, V) on the discovered
   * MirrorUsagePointListLink, reusing definitions that already exist, and publish meter values there
   * instead of on a pre-provisioned standard MirrorUsagePoint. Pre-provisioned and extension
   * MirrorUsagePoints are left as they are. Off by default so existing deployments see no new writes.
   */
  registerReadingTypes?: boolean;
}

export interface TelemetryPublishOptions extends CsipWorkOptions {
  /** Current authority set. Pending work outside it is discarded before any transport call. */
  eligibleLFDIs?: ReadonlySet<string>;
}

export class TelemetryPublisher {
  readonly #resources: ResourceClient;
  readonly #source: TelemetrySource;
  readonly #now: () => number;
  readonly #maxQueue: number;
  readonly #maxProfiles: number;
  readonly #concurrency: number;
  readonly #workBatchSize: number;
  readonly #staggerInitialRun: boolean;
  readonly #startedAt: number;
  readonly #pending = new Map<string, TelemetryJob>();
  readonly #completed = new Set<string>();
  readonly #quarantine: TelemetryQuarantineEntry[] = [];
  readonly #lastRun = new Map<string, number>();
  #drainPromise?: Promise<TelemetryDrainOutcome>;

  constructor(options: TelemetryPublisherOptions) {
    this.#resources = options.resources;
    this.#source = options.source;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    this.#maxQueue = options.maxQueue ?? DEFAULT_MAX_TELEMETRY_QUEUE;
    this.#maxProfiles = options.maxProfiles ?? DEFAULT_MAX_TELEMETRY_PROFILES;
    this.#workBatchSize = options.workBatchSize ?? DEFAULT_TELEMETRY_WORK_BATCH_SIZE;
    this.#staggerInitialRun = options.staggerInitialRun ?? true;
    this.#startedAt = this.#now();
    if (!Number.isSafeInteger(this.#maxQueue) || this.#maxQueue < MAX_JOBS_PER_PROFILE) {
      throw new CsipDiscoveryError(`maxQueue must be a safe integer of at least ${MAX_JOBS_PER_PROFILE}`);
    }
    if (!Number.isSafeInteger(this.#maxProfiles) || this.#maxProfiles <= 0) {
      throw new CsipDiscoveryError('maxProfiles must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.#workBatchSize) || this.#workBatchSize <= 0 || this.#workBatchSize > 500) {
      throw new CsipDiscoveryError('workBatchSize must be a positive safe integer no greater than 500');
    }
    this.#concurrency = options.concurrency ?? DEFAULT_TELEMETRY_CONCURRENCY;
    if (!Number.isSafeInteger(this.#concurrency) || this.#concurrency <= 0 || this.#concurrency > MAX_TELEMETRY_CONCURRENCY) {
      throw new CsipDiscoveryError(`concurrency must be a positive safe integer no greater than ${MAX_TELEMETRY_CONCURRENCY}`);
    }
  }

  #requireRoutedQueue(): void {
    if (this.#maxQueue < MAX_JOBS_PER_ROUTED_PROFILE) {
      throw new CsipDiscoveryError(`maxQueue must be at least ${MAX_JOBS_PER_ROUTED_PROFILE} for reading routes`);
    }
  }

  async discover(
    deviceCapabilityHref: string,
    eligibleLFDIs: ReadonlySet<string>,
    options: TelemetryDiscoveryOptions = {},
  ): Promise<TelemetryProfile[]> {
    throwIfAborted(options.signal);
    if (eligibleLFDIs.size > this.#maxProfiles) {
      throw new CsipDiscoveryError(`telemetry discovery exceeded the ${this.#maxProfiles}-profile limit`);
    }
    const register = options.registerReadingTypes === true;
    if (register) this.#requireRoutedQueue();
    const fleet = options.snapshot
      ? this.#resources.requireEndDeviceFleet(deviceCapabilityHref, options.snapshot)
      : await this.#resources.endDeviceFleet(deviceCapabilityHref);
    const capability = fleet.capability;
    if (!capability.EndDeviceListLink || !capability.MirrorUsagePointListLink) {
      throw new CsipDiscoveryError('telemetry discovery requires EndDeviceListLink and MirrorUsagePointListLink');
    }
    const endDevices = fleet.endDevices;
    const usagePointListHref = capability.MirrorUsagePointListLink;
    const usagePoints = await this.#resources.mirrorUsagePoints(usagePointListHref);
    const { byLfdi, classify } = indexEndDevices(this.#resources, endDevices);
    const targets = [...eligibleLFDIs].filter(lFDI => {
      const device = classify(lFDI);
      if (device === 'invalid-link') this.#quarantineEntry({ lFDI, reason: device });
      return typeof device !== 'string';
    });
    // Registered reading routes are recognized by their stable mRIDs, so they never make a
    // pre-provisioned standard MirrorUsagePoint look ambiguous.
    const ownedMrids = new Set<string>();
    // Without registration only existing HexBinary128 identifiers can match.
    const listed = new Set<string>();
    if (!register) for (const { mRID } of usagePoints) {
      if (/^[0-9A-F]{32}$/.test(mRID)) listed.add(mRID);
    }
    if (register || listed.size) for (const lFDI of targets) {
      for (const field of TELEMETRY_METER_FIELDS) {
        const { usagePointMrid } = telemetryReadingIdentity(lFDI, field);
        if (register || listed.has(usagePointMrid)) ownedMrids.add(usagePointMrid);
      }
    }
    interface UsagePointRoute {
      href?: string;
      mRID: string;
      postRate?: number;
    }
    interface UsagePointRoutes {
      standard?: UsagePointRoute;
      extension?: UsagePointRoute;
      standardAmbiguous?: true;
      extensionAmbiguous?: true;
    }
    const usagePointsByLfdi = new Map<string, UsagePointRoutes>();
    for (const usagePoint of usagePoints) {
      if (ownedMrids.has(usagePoint.mRID)) continue;
      const deviceLfdi = tryNormalizeLfdi(usagePoint.deviceLFDI) ?? usagePoint.deviceLFDI;
      const routes = usagePointsByLfdi.get(deviceLfdi) ?? {};
      const route: UsagePointRoute = {
        ...(usagePoint.href ? { href: usagePoint.href } : {}),
        mRID: usagePoint.mRID,
        ...(usagePoint.postRate !== undefined ? { postRate: usagePoint.postRate } : {}),
      };
      if (usagePoint.mRID.startsWith('fortress:')) {
        if (routes.extension) routes.extensionAmbiguous = true;
        else routes.extension = route;
      } else if (routes.standard) routes.standardAmbiguous = true;
      else routes.standard = route;
      usagePointsByLfdi.set(deviceLfdi, routes);
    }
    let registered = register ? this.#indexReadingRoutes(usagePoints, ownedMrids) : undefined;
    usagePoints.length = 0;
    const derReads = new Map<string, Promise<Awaited<ReturnType<ResourceClient['ders']>>>>();
    const readDers = (href: string): Promise<Awaited<ReturnType<ResourceClient['ders']>>> => {
      const canonical = deviceHref(this.#resources, href);
      let pending = derReads.get(canonical);
      if (!pending) {
        pending = this.#resources.ders(href);
        derReads.set(canonical, pending);
      }
      return pending;
    };
    interface Registration {
      field: TelemetryMeterField;
      location?: string;
      error?: unknown;
    }
    const locationUses = new Map<string, number>();
    const discoverDevice = async (lFDI: string) => {
      throwIfAborted(options.signal);
      const device = byLfdi.get(lFDI)!;
      const routes = usagePointsByLfdi.get(lFDI);
      const standard = register ? undefined : routes?.standard;
      const extension = routes?.extension;
      if ((!register && (!standard || routes?.standardAmbiguous)) || routes?.extensionAmbiguous) {
        throw new CsipDiscoveryError(`telemetry MUP routes are missing or ambiguous for LFDI ${lFDI}`);
      }
      if (standard && !standard.href) throw new CsipDiscoveryError(`standard MUP has no href for LFDI ${lFDI}`);
      if (extension && !extension.href) {
        throw new CsipDiscoveryError(`extension MUP has no href for LFDI ${lFDI}`);
      }
      if (standard?.href) deviceHref(this.#resources, standard.href);
      if (extension?.href) deviceHref(this.#resources, extension.href);
      const advertisedRate = standard?.postRate ?? MIN_TELEMETRY_INTERVAL_SECONDS;
      if (!Number.isSafeInteger(advertisedRate) || advertisedRate <= 0) {
        throw new CsipDiscoveryError(`standard MUP has invalid postRate for LFDI ${lFDI}`);
      }
      const extensionAdvertisedRate = extension?.postRate ?? MIN_TELEMETRY_INTERVAL_SECONDS;
      if (!Number.isSafeInteger(extensionAdvertisedRate) || extensionAdvertisedRate <= 0) {
        throw new CsipDiscoveryError(`extension MUP has invalid postRate for LFDI ${lFDI}`);
      }

      let derStatusHref: string | undefined;
      let derCapabilityHref: string | undefined;
      if (device.DERListLink) {
        const ders = await readDers(device.DERListLink);
        for (const der of ders) if (der.href !== undefined) deviceHref(this.#resources, der.href);
        const statusLinks = [...new Set(ders.flatMap((der) => der.DERStatusLink ? [der.DERStatusLink] : []))];
        const capabilityLinks = [...new Set(ders.flatMap((der) => der.DERCapabilityLink ? [der.DERCapabilityLink] : []))];
        if (statusLinks.length > 1 || capabilityLinks.length > 1) {
          throw new CsipDiscoveryError(`DER telemetry routes are ambiguous for LFDI ${lFDI}`);
        }
        derStatusHref = statusLinks[0];
        derCapabilityHref = capabilityLinks[0];
        if (derStatusHref) deviceHref(this.#resources, derStatusHref);
        if (derCapabilityHref) deviceHref(this.#resources, derCapabilityHref);
      }
      // Only definitions that the server does not already hold are created.
      const registrations: Registration[] = [];
      if (registered) {
        for (const field of TELEMETRY_METER_FIELDS) {
          if (registered.byMrid.has(telemetryReadingIdentity(lFDI, field).usagePointMrid)) continue;
          throwIfAborted(options.signal);
          try {
            const location = await this.#resources.registerMirrorUsagePoint(usagePointListHref, readingDefinition(lFDI, field));
            locationUses.set(location, (locationUses.get(location) ?? 0) + 1);
            registrations.push({ field, location });
          } catch (error) {
            const lookup = mayRepeat(error)
              || (error instanceof CsipProtocolError && (error.status === 204 || error.status === 409));
            if (!lookup) throw error;
            registrations.push({ field, error });
          }
        }
      }
      const profile: TelemetryProfile = {
        lFDI,
        intervalSeconds: Math.max(MIN_TELEMETRY_INTERVAL_SECONDS, advertisedRate),
        rateClamped: advertisedRate < MIN_TELEMETRY_INTERVAL_SECONDS,
        ...(standard?.href ? { standardMupHref: standard.href, standardMupMrid: standard.mRID } : {}),
        ...(extension?.href ? {
          extensionMupHref: extension.href,
          extensionMupMrid: extension.mRID,
          extensionIntervalSeconds: Math.max(MIN_TELEMETRY_INTERVAL_SECONDS, extensionAdvertisedRate),
        } : {}),
        ...(derStatusHref ? { derStatusHref } : {}),
        ...(derCapabilityHref ? { derCapabilityHref } : {}),
      };
      return { profile, registrations };
    };
    const errors: unknown[] = [];
    const failed = (lFDI: string, error: unknown) => {
      throwIfAborted(options.signal);
      if (!(error instanceof CsipError)) throw error;
      this.#quarantineEntry({ lFDI, reason: errorMessage(error) });
      // Without one usable device the fault may be the server's, not a device's.
      if (errors.push(error) === targets.length) throw errors[0];
    };
    const results = await mapConcurrent(targets, this.#concurrency, lFDI =>
      discoverDevice(lFDI).catch(error => failed(lFDI, error)), options.signal);
    const discovered = results.filter(result => result !== undefined);
    if (!registered) return discovered.map(({ profile }) => profile);

    if (discovered.some(({ registrations }) => registrations.length > 0)) {
      // Registration dropped the cached list pages; this reread is the server's inventory after it.
      throwIfAborted(options.signal);
      registered = this.#indexReadingRoutes(await this.#resources.mirrorUsagePoints(usagePointListHref), ownedMrids);
    }
    const inventory = registered;
    return discovered.flatMap(({ profile, registrations }) => {
      try {
        const readingRoutes = TELEMETRY_METER_FIELDS.map((field) => {
          const registration = registrations.find((entry) => entry.field === field);
          return this.#readingRoute(profile.lFDI, field, inventory, registration, locationUses);
        });
        return { ...profile, readingRoutes };
      } catch (error) {
        failed(profile.lFDI, error);
        return [];
      }
    });
  }

  /** Indexes the inventory's registered reading routes by usage point mRID, with every user of each href. */
  #indexReadingRoutes(
    usagePoints: readonly CsipMirrorUsagePoint[],
    ownedMrids: ReadonlySet<string>,
  ): ReadingRouteInventory {
    const byMrid = new Map<string, CsipMirrorUsagePoint[]>();
    const hrefUsers = new Map<string, Set<string>>();
    for (const usagePoint of usagePoints) {
      if (usagePoint.href) {
        let href: string | undefined;
        try {
          href = deviceHref(this.#resources, usagePoint.href);
        } catch {
          // An unusable href cannot collide with a usable reading route; it is never followed.
        }
        if (href) hrefUsers.set(href, (hrefUsers.get(href) ?? new Set()).add(usagePoint.mRID));
      }
      if (ownedMrids.has(usagePoint.mRID)) byMrid.set(usagePoint.mRID, [...(byMrid.get(usagePoint.mRID) ?? []), usagePoint]);
    }
    return { byMrid, hrefUsers };
  }

  #readingRoute(
    lFDI: string,
    field: TelemetryMeterField,
    inventory: ReadingRouteInventory,
    registration: { location?: string; error?: unknown } | undefined,
    locationUses: ReadonlyMap<string, number>,
  ): TelemetryReadingRoute {
    const { usagePointMrid, readingMrid } = telemetryReadingIdentity(lFDI, field);
    const matches = inventory.byMrid.get(usagePointMrid) ?? [];
    if (matches.length === 0) {
      if (registration?.error !== undefined) throw registration.error;
      throw new CsipDiscoveryError(registration?.location
        ? `registered ${field} MirrorUsagePoint at ${registration.location} is missing from the server inventory for LFDI ${lFDI}`
        : `${field} MirrorUsagePoint is missing for LFDI ${lFDI}`);
    }
    if (matches.length > 1) throw new CsipDiscoveryError(`${field} MirrorUsagePoint is ambiguous for LFDI ${lFDI}`);
    const [usagePoint] = matches;
    if ((tryNormalizeLfdi(usagePoint.deviceLFDI) ?? usagePoint.deviceLFDI) !== lFDI) {
      throw new CsipDiscoveryError(`${field} MirrorUsagePoint ${usagePointMrid} belongs to another device`);
    }
    const expected = READING_DEFINITIONS[field].readingType;
    const readings = [...usagePoint.MirrorMeterReadings, ...(usagePoint.MirrorMeterReadingDefinitions ?? [])]
      .filter((reading) => reading.mRID === readingMrid);
    const conflicting = readings.length === 0 || readings.some(({ ReadingType: type }) => type.uom !== expected.uom
      || (type.phase ?? 0) !== (expected.phase ?? 0)
      || (type.powerOfTenMultiplier ?? 0) !== (expected.powerOfTenMultiplier ?? 0));
    if (conflicting) {
      throw new CsipDiscoveryError(`${field} MirrorUsagePoint ${usagePointMrid} does not hold the expected reading definition`);
    }
    const listedHref = usagePoint.href ? deviceHref(this.#resources, usagePoint.href) : undefined;
    if (registration?.location && listedHref && listedHref !== registration.location) {
      throw new CsipDiscoveryError(`${field} registration Location ${registration.location} does not match the server inventory`);
    }
    const href = registration?.location ? deviceHref(this.#resources, registration.location) : listedHref;
    if (!href) throw new CsipDiscoveryError(`${field} MirrorUsagePoint has no href for LFDI ${lFDI}`);
    const users = inventory.hrefUsers.get(href);
    if (users && [...users].some((mRID) => mRID !== usagePointMrid)) {
      throw new CsipDiscoveryError(`reading route Location ${href} is reused by another MirrorUsagePoint`);
    }
    // Without a listed owner, a Location given out more than once belongs to nobody.
    if (!users && (locationUses.get(href) ?? 0) > 1) {
      throw new CsipDiscoveryError(`reading route Location ${href} is reused`);
    }
    const intervalSeconds = usagePoint.postRate ?? MIN_TELEMETRY_INTERVAL_SECONDS;
    if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0) {
      throw new CsipDiscoveryError(`${field} MirrorUsagePoint has invalid postRate for LFDI ${lFDI}`);
    }
    return { field, href, usagePointMrid, readingMrid, intervalSeconds };
  }

  async runDue(
    profiles: readonly TelemetryProfile[],
    options: TelemetryPublishOptions = {},
  ): Promise<TelemetryPublishResult> {
    if (profiles.length > this.#maxProfiles) {
      throw new CsipDiscoveryError(`telemetry publication exceeded the ${this.#maxProfiles}-profile limit`);
    }
    const routed = profiles.some((profile) => profile.readingRoutes !== undefined);
    if (routed) this.#requireRoutedQueue();
    const eligibleLFDIs = options.eligibleLFDIs ?? new Set(profiles.map(({ lFDI }) => lFDI));
    const publishOptions = { ...options, eligibleLFDIs };
    const active = activeReadingRoutes(profiles);
    const total = emptyResult();
    const attempted = new Set<string>();
    addResult(total, await this.#retryPending(attempted, publishOptions, active));
    const jobsPerProfile = routed ? MAX_JOBS_PER_ROUTED_PROFILE : MAX_JOBS_PER_PROFILE;
    const batchSize = Math.min(this.#workBatchSize, Math.floor(this.#maxQueue / jobsPerProfile));
    for (let offset = 0; offset < profiles.length; offset += batchSize) {
      throwIfAborted(options.signal);
      const batch = profiles.slice(offset, offset + batchSize);
      const due = batch.flatMap((profile) => {
        const now = this.#now();
        const standardKey = `${profile.lFDI}:standard`;
        const extensionKey = `${profile.lFDI}:extensions`;
        const standardDue = (profile.standardMupHref !== undefined || profile.derStatusHref !== undefined
          || profile.derCapabilityHref !== undefined) && this.#isRunDue(standardKey, now, profile.intervalSeconds);
        const extensionsDue = profile.extensionMupHref !== undefined
          && this.#isRunDue(extensionKey, now, profile.extensionIntervalSeconds ?? MIN_TELEMETRY_INTERVAL_SECONDS);
        const readings = new Set<TelemetryMeterField>();
        for (const route of profile.readingRoutes ?? []) {
          if (this.#isRunDue(readingRunKey(profile.lFDI, route), now, route.intervalSeconds)) readings.add(route.field);
        }
        return standardDue || extensionsDue || readings.size > 0
          ? [{ profile, now, standardKey, extensionKey, lanes: { standard: standardDue, extensions: extensionsDue, readings } }]
          : [];
      });
      let samples: ReadonlyMap<string, TelemetrySample | Error> | undefined;
      if (due.length > 0 && this.#source.readMany) {
        try {
          samples = await this.#source.readMany(due.map(({ profile }) => profile.lFDI));
        } catch (error) {
          for (const { profile } of due) {
            this.#quarantineEntry({ lFDI: profile.lFDI, reason: errorMessage(error) });
          }
          total.quarantined += due.length;
          addResult(total, await this.#retryPending(attempted, publishOptions, active));
          continue;
        }
      }
      const queued = await mapConcurrent(due, this.#concurrency, async ({
        profile, now, standardKey, extensionKey, lanes,
      }) => {
        const batchSample = samples?.get(profile.lFDI);
        const result = samples
          ? batchSample instanceof Error
            ? this.#quarantineSample(profile.lFDI, batchSample)
            : batchSample === undefined
              ? this.#quarantineSample(profile.lFDI, new Error('batch telemetry source omitted the requested LFDI'))
              : await this.#queue(profile, lanes, batchSample)
          : await this.#queue(profile, lanes);
        if (result.backpressured === 0) {
          if (lanes.standard) this.#lastRun.set(standardKey, now);
          if (lanes.extensions) this.#lastRun.set(extensionKey, now);
          for (const route of profile.readingRoutes ?? []) {
            if (lanes.readings.has(route.field)) this.#lastRun.set(readingRunKey(profile.lFDI, route), now);
          }
        }
        return result;
      }, options.signal);
      for (const result of queued) addResult(total, result);
      addResult(total, await this.#retryPending(attempted, publishOptions, active));
    }
    return total;
  }

  async publish(profile: TelemetryProfile, options: TelemetryPublishOptions = {}): Promise<TelemetryPublishResult> {
    if (profile.readingRoutes !== undefined) this.#requireRoutedQueue();
    const publishOptions = { ...options, eligibleLFDIs: options.eligibleLFDIs ?? new Set([profile.lFDI]) };
    const active = activeReadingRoutes([profile]);
    this.#prunePending(publishOptions, active);
    const readings = new Set((profile.readingRoutes ?? []).map(({ field }) => field));
    const queued = await this.#queue(profile, { standard: true, extensions: true, readings });
    const flushed = await this.#retryPending(new Set<string>(), publishOptions, active);
    addResult(queued, flushed);
    return queued;
  }

  async #queue(
    profile: TelemetryProfile,
    lanes: TelemetryLanes,
    batchSample?: TelemetrySample,
  ): Promise<TelemetryPublishResult> {
    let jobs: TelemetryJob[];
    try {
      const sample = batchSample ?? await this.#source.read(profile.lFDI);
      jobs = buildJobs(profile, validateSample(sample), lanes);
    } catch (error) {
      this.#quarantineEntry({ lFDI: profile.lFDI, reason: errorMessage(error) });
      return { ...emptyResult(), quarantined: 1 };
    }
    const fresh = jobs.filter((job) => !this.#pending.has(job.id) && !this.#completed.has(job.id));
    if (this.#pending.size + fresh.length > this.#maxQueue) {
      return { ...emptyResult(), backpressured: fresh.length };
    }
    for (const job of fresh) {
      this.#pending.set(job.id, job);
    }
    return { ...emptyResult(), queued: fresh.length };
  }

  #quarantineSample(lFDI: string, error: Error): TelemetryPublishResult {
    this.#quarantineEntry({ lFDI, reason: errorMessage(error) });
    return { ...emptyResult(), quarantined: 1 };
  }

  retryPending(options: TelemetryPublishOptions = {}): Promise<TelemetryPublishResult> {
    return this.#retryPending(new Set<string>(), options);
  }

  async #retryPending(
    attempted: Set<string>,
    options: TelemetryPublishOptions,
    active?: ActiveReadingRoutes,
  ): Promise<TelemetryPublishResult> {
    if (this.#drainPromise) {
      const joined = await this.#drainPromise;
      for (const id of joined.attempted) attempted.add(id);
      const followup = await this.#retryPending(attempted, options, active);
      const result = { ...joined.result };
      addResult(result, followup);
      return result;
    }
    const drain = this.#performDrain(attempted, options, active);
    const locked = drain.finally(() => {
      if (this.#drainPromise === locked) this.#drainPromise = undefined;
    });
    this.#drainPromise = locked;
    return (await locked).result;
  }

  #prunePending(options: TelemetryPublishOptions, active?: ActiveReadingRoutes): void {
    throwIfAborted(options.signal);
    for (const [id, job] of this.#pending) {
      const ineligible = options.eligibleLFDIs && !options.eligibleLFDIs.has(job.lFDI);
      const obsolete = active && job.kind === 'reading' && (active.lFDIs.has(job.lFDI) || active.hrefs.has(job.href))
        && !active.routes.has(readingRouteKey(job.lFDI, job.href, job.payload.mRID));
      if (ineligible || obsolete) this.#pending.delete(id);
    }
  }

  async #performDrain(
    attempted: Set<string>,
    options: TelemetryPublishOptions,
    active?: ActiveReadingRoutes,
  ): Promise<TelemetryDrainOutcome> {
    const result = emptyResult();
    while (true) {
      this.#prunePending(options, active);
      const jobs = [...this.#pending.values()].filter((job) => !attempted.has(job.id));
      if (jobs.length === 0) return { result, attempted };
      for (const job of jobs) attempted.add(job.id);
      const outcomes = await mapConcurrent(jobs, this.#concurrency, async (job) => {
        try {
          await this.#send(job);
          this.#pending.delete(job.id);
          this.#rememberCompleted(job.id);
          return 'sent' as const;
        } catch (error) {
          if (mayRepeat(error)) {
            return 'retryable' as const;
          }
          this.#pending.delete(job.id);
          this.#quarantineEntry({
            lFDI: job.lFDI,
            timestamp: job.timestamp,
            jobId: job.id,
            reason: errorMessage(error),
          });
          return 'quarantined' as const;
        }
      }, options.signal);
      for (const outcome of outcomes) {
        if (outcome === 'sent') result.sent += 1;
        else if (outcome === 'retryable') result.retryableFailures += 1;
        else result.quarantined += 1;
      }
    }
  }

  diagnostics(): { pending: number; quarantine: TelemetryQuarantineEntry[] } {
    return { pending: this.#pending.size, quarantine: structuredClone(this.#quarantine) };
  }

  async #send(job: TelemetryJob): Promise<void> {
    if (job.kind === 'mup') await this.#resources.postMirrorUsagePoint(job.href, job.payload);
    else if (job.kind === 'reading') await this.#resources.postMirrorMeterReading(job.href, job.payload);
    else if (job.kind === 'status') await this.#resources.putDerStatus(job.href, job.payload, { encoding: job.encoding });
    else await this.#resources.putDerCapability(job.href, job.payload);
  }

  #isRunDue(key: string, now: number, intervalSeconds: number): boolean {
    const lastRun = this.#lastRun.get(key);
    if (lastRun !== undefined) return now - lastRun >= intervalSeconds;
    if (!this.#staggerInitialRun) return true;
    const initialOffset = 1 + stableOffset(key, intervalSeconds);
    return now >= this.#startedAt + initialOffset;
  }

  #quarantineEntry(entry: TelemetryQuarantineEntry): void {
    if (this.#quarantine.length >= this.#maxQueue) this.#quarantine.shift();
    this.#quarantine.push(entry);
  }

  #rememberCompleted(jobId: string): void {
    if (this.#completed.size >= this.#maxQueue) {
      const oldest = this.#completed.values().next().value as string | undefined;
      if (oldest !== undefined) this.#completed.delete(oldest);
    }
    this.#completed.add(jobId);
  }
}

function validateSample(sample: TelemetrySample): TelemetrySample {
  if (!Number.isSafeInteger(sample.timestamp) || sample.timestamp < 0) throw new Error('timestamp must be a non-negative safe integer');
  for (const field of ['activePowerW', 'reactivePowerVar', 'frequencyHz', 'voltageV'] as const) {
    const value = sample[field];
    if (value !== undefined && !Number.isFinite(value)) throw new Error(`${field} must be finite`);
  }
  for (const [part, value] of Object.entries(sample.timestamps ?? {})) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`timestamps.${part} must be a non-negative safe integer`);
    }
  }
  if (sample.status) {
    const { manufacturerStatus, ...numeric } = sample.status;
    for (const [field, value] of Object.entries(numeric)) {
      if (value !== undefined && !Number.isFinite(value)) throw new Error(`status.${field} must be finite`);
    }
    const soc = sample.status.stateOfChargePercent;
    if (soc !== undefined && (soc < 0 || soc > 100)) throw new Error('status.stateOfChargePercent must be between 0 and 100');
    // These are IEEE 2030.5 UInt8 values; anything else would be misread or rejected by the server.
    for (const field of ['localControlModeStatus', 'inverterStatus', 'storageModeStatus'] as const) {
      const value = sample.status[field];
      if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 255)) {
        throw new Error(`status.${field} must be an integer between 0 and 255`);
      }
    }
    // String6 in the schema: truncating would send a status the device never reported.
    if (manufacturerStatus !== undefined && (typeof manufacturerStatus !== 'string' || [...manufacturerStatus].length > 6)) {
      throw new Error('status.manufacturerStatus must be a string of at most 6 characters');
    }
  }
  if (sample.capability) {
    for (const [field, value] of Object.entries(sample.capability)) {
      if (value !== undefined && !Number.isFinite(value)) throw new Error(`capability.${field} must be finite`);
    }
  }
  for (const extension of sample.extensions ?? []) {
    if (!extension.mRID.startsWith('fortress:') || extension.mRID.length === 'fortress:'.length) {
      throw new Error('extension mRID must use the fortress: namespace');
    }
    if (!Number.isFinite(extension.value)) throw new Error(`extension ${extension.mRID} value must be finite`);
  }
  return sample;
}

function partTime(sample: TelemetrySample, part: TelemetryMeterField | 'status'): number {
  return sample.timestamps?.[part] ?? sample.timestamp;
}

function buildJobs(profile: TelemetryProfile, sample: TelemetrySample, lanes: TelemetryLanes): TelemetryJob[] {
  const jobs: TelemetryJob[] = [];
  const standardReadings = profile.readingRoutes ? [] : standardMeterReadings(sample);
  if (lanes.standard && standardReadings.length > 0) {
    if (!profile.standardMupHref || !profile.standardMupMrid) throw new Error('standard telemetry has no discovered standard MUP');
    jobs.push({
      id: `${profile.lFDI}:${sample.timestamp}:standard`,
      lFDI: profile.lFDI,
      timestamp: sample.timestamp,
      kind: 'mup',
      href: profile.standardMupHref,
      payload: {
        mRID: profile.standardMupMrid,
        deviceLFDI: profile.lFDI,
        MirrorMeterReadings: standardReadings,
      },
    });
  }
  for (const route of profile.readingRoutes ?? []) {
    const value = sample[route.field];
    if (!lanes.readings.has(route.field) || value === undefined) continue;
    const { readingType } = READING_DEFINITIONS[route.field];
    const time = partTime(sample, route.field);
    jobs.push({
      id: `${profile.lFDI}:${time}:reading:${route.readingMrid}:${route.href}`,
      lFDI: profile.lFDI,
      timestamp: time,
      kind: 'reading',
      href: route.href,
      payload: {
        mRID: route.readingMrid,
        ReadingType: readingType,
        Reading: {
          timePeriod: { start: time, duration: 0 },
          value: checkedReadingValue(Math.round(value * 10 ** -(readingType.powerOfTenMultiplier ?? 0))),
        },
      },
    });
  }
  if (lanes.standard && sample.status && profile.derStatusHref) {
    const time = partTime(sample, 'status');
    const encoding = profile.statusEncoding ?? 'legacy';
    jobs.push({
      id: `${profile.lFDI}:${time}:status`,
      lFDI: profile.lFDI,
      timestamp: time,
      kind: 'status',
      href: profile.derStatusHref,
      payload: statusPayload(sample, encoding),
      encoding,
    });
  }
  if (lanes.standard && sample.capability && profile.derCapabilityHref) {
    jobs.push({
      id: `${profile.lFDI}:${sample.timestamp}:capability`,
      lFDI: profile.lFDI,
      timestamp: sample.timestamp,
      kind: 'capability',
      href: profile.derCapabilityHref,
      payload: capabilityPayload(sample),
    });
  }
  if (lanes.extensions && (sample.extensions?.length ?? 0) > 0) {
    if (!profile.extensionMupHref || !profile.extensionMupMrid) throw new Error('extension telemetry has no discovered extension MUP');
    jobs.push({
      id: `${profile.lFDI}:${sample.timestamp}:extensions`,
      lFDI: profile.lFDI,
      timestamp: sample.timestamp,
      kind: 'mup',
      href: profile.extensionMupHref,
      payload: {
        mRID: profile.extensionMupMrid,
        deviceLFDI: profile.lFDI,
        MirrorMeterReadings: sample.extensions!.map((extension) => ({
          mRID: extension.mRID.replace(/\W/g, ''),
          description: extension.mRID,
          ReadingType: {
            uom: extension.uom,
            mRID: extension.mRID,
            dataQualifier: 12,
            ...(extension.powerOfTenMultiplier !== undefined
              ? { powerOfTenMultiplier: extension.powerOfTenMultiplier }
              : {}),
          },
          Reading: { timePeriod: { start: sample.timestamp, duration: 0 }, value: extension.value },
        })),
      },
    });
  }
  return jobs;
}

function stableOffset(value: string, modulo: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % modulo;
}

function standardMeterReadings(sample: TelemetrySample): CsipMirrorMeterReading[] {
  const readings: CsipMirrorMeterReading[] = [];
  const add = (
    field: TelemetryMeterField,
    mRID: string,
    description: string,
    uom: CsipMirrorMeterReading['ReadingType']['uom'],
    value: number | undefined,
    multiplier = 0,
  ): void => {
    if (value === undefined) return;
    readings.push({
      mRID,
      description,
      ReadingType: { uom, dataQualifier: 12, powerOfTenMultiplier: multiplier },
      Reading: { timePeriod: { start: partTime(sample, field), duration: 0 }, value },
    });
  };
  add('activePowerW', 'csip-active-power', 'Active power', Uom.W, sample.activePowerW);
  add('reactivePowerVar', 'csip-reactive-power', 'Reactive power', Uom.var, sample.reactivePowerVar);
  add('frequencyHz', 'csip-frequency', 'Frequency', Uom.Hz, sample.frequencyHz === undefined ? undefined : Math.round(sample.frequencyHz * 100), -2);
  add('voltageV', 'csip-voltage', 'Phase voltage', Uom.Voltage, sample.voltageV === undefined ? undefined : Math.round(sample.voltageV * 10), -1);
  return readings;
}

/**
 * `legacy` keeps the original document. `standard` sends state of charge in hundredths of a percent,
 * connect status and alarms as IEEE 2030.5 bit fields, and timestamps all status values except alarms.
 * The four newer statuses always carry the schema's dateTime. Absent values are never filled in.
 */
function statusPayload(sample: TelemetrySample, encoding: CsipDerStatusEncoding): CsipDerStatus {
  const status = sample.status!;
  const dateTime = partTime(sample, 'status');
  const standard = encoding === 'standard';
  const original = <T>(value: T) => standard ? { dateTime, value } : { value };
  const stamped = <T>(value: T) => ({ dateTime, value });
  if (standard) {
    for (const [field, octets] of [
      ['operationalMode', 1], ['connectionStatus', 1], ['storageConnectionStatus', 1], ['alarms', 4],
    ] as const) {
      const value = status[field];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (8 * octets))) {
        throw new Error(`status.${field} must be an unsigned ${8 * octets}-bit integer for the standard encoding`);
      }
    }
  }
  const soc = status.stateOfChargePercent;
  return {
    readingTime: dateTime,
    ...(status.operationalMode !== undefined ? { operationalModeStatus: original(status.operationalMode) } : {}),
    ...(status.connectionStatus !== undefined ? { genConnectStatus: original(status.connectionStatus) } : {}),
    ...(status.alarms !== undefined ? { alarmStatus: { value: status.alarms } } : {}),
    ...(soc !== undefined ? { stateOfChargeStatus: original(standard ? Math.round(soc * 100) : soc) } : {}),
    ...(status.storageConnectionStatus !== undefined ? { storConnectStatus: original(status.storageConnectionStatus) } : {}),
    ...(status.localControlModeStatus !== undefined ? { localControlModeStatus: stamped(status.localControlModeStatus) } : {}),
    ...(status.manufacturerStatus !== undefined ? { manufacturerStatus: stamped(status.manufacturerStatus) } : {}),
    ...(status.inverterStatus !== undefined ? { inverterStatus: stamped(status.inverterStatus) } : {}),
    ...(status.storageModeStatus !== undefined ? { storageModeStatus: stamped(status.storageModeStatus) } : {}),
  };
}

function capabilityPayload(sample: TelemetrySample): CsipDerCapability {
  const capability = sample.capability!;
  return {
    ...(capability.maxPowerW !== undefined ? { rtgMaxW: capability.maxPowerW } : {}),
    ...(capability.maxEnergyWh !== undefined ? { rtgMaxWh: capability.maxEnergyWh } : {}),
    ...(capability.maxAmpHours !== undefined ? { rtgMaxAh: capability.maxAmpHours } : {}),
    ...(capability.maxChargeW !== undefined ? { rtgMaxChargeRateW: capability.maxChargeW } : {}),
    ...(capability.maxDischargeW !== undefined ? { rtgMaxDischargeRateW: capability.maxDischargeW } : {}),
  };
}

function emptyResult(): TelemetryPublishResult {
  return { queued: 0, sent: 0, retryableFailures: 0, quarantined: 0, backpressured: 0 };
}

function addResult(target: TelemetryPublishResult, source: TelemetryPublishResult): void {
  target.queued += source.queued;
  target.sent += source.sent;
  target.retryableFailures += source.retryableFailures;
  target.quarantined += source.quarantined;
  target.backpressured += source.backpressured;
}

/**
 * A transport can report a write whose result is unknown, or one it never sent because its helper is
 * unavailable, as not retryable. Telemetry still keeps both like a timeout: every job repeats with its own identity, and a creation is first looked up in the server's list.
 */
function mayRepeat(error: unknown): boolean {
  return error instanceof CsipError
    && (error.retryable || ['CSIP_WRITE_UNKNOWN', 'CSIP_NATIVE_UNAVAILABLE'].includes(String((error as { code?: unknown }).code)));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ReadingRouteInventory {
  byMrid: ReadonlyMap<string, readonly CsipMirrorUsagePoint[]>;
  /** Usage point mRIDs listed at each canonical href. */
  hrefUsers: ReadonlyMap<string, ReadonlySet<string>>;
}

function readingDefinition(lFDI: string, field: TelemetryMeterField): CsipMirrorUsagePoint {
  const { usagePointMrid, readingMrid } = telemetryReadingIdentity(lFDI, field);
  const { description, readingType } = READING_DEFINITIONS[field];
  return {
    mRID: usagePointMrid,
    description,
    roleFlags: '0049',
    serviceCategoryKind: 0,
    status: 1,
    deviceLFDI: lFDI,
    MirrorMeterReadings: [],
    MirrorMeterReadingDefinitions: [{ mRID: readingMrid, description, ReadingType: readingType }],
  };
}

function readingRunKey(lFDI: string, route: TelemetryReadingRoute): string {
  return `${lFDI}:reading:${route.readingMrid}`;
}

function readingRouteKey(lFDI: string, href: string, readingMrid: string): string {
  return `${lFDI}\0${href}\0${readingMrid}`;
}

function activeReadingRoutes(profiles: readonly TelemetryProfile[]): ActiveReadingRoutes {
  const routes = new Set<string>();
  const hrefs = new Set<string>();
  for (const profile of profiles) {
    for (const route of profile.readingRoutes ?? []) {
      const expected = telemetryReadingIdentity(profile.lFDI, route.field);
      if (route.usagePointMrid !== expected.usagePointMrid || route.readingMrid !== expected.readingMrid) {
        throw new CsipDiscoveryError(`telemetry reading route does not match device and field: ${route.field}`);
      }
      hrefs.add(route.href);
      routes.add(readingRouteKey(profile.lFDI, route.href, route.readingMrid));
    }
  }
  return { lFDIs: new Set(profiles.map(({ lFDI }) => lFDI)), hrefs, routes };
}
