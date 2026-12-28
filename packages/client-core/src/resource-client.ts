import { tryNormalizeLfdi } from './identity.js';
import {
  parseDERProgramList,
  parseDefaultDERControl,
  parseDERCurve,
  parseDERCurveList,
  parseDERControlList,
  parseDERList,
  parseDeviceCapability,
  parseEndDeviceList,
  parseDERStatus,
  parseFunctionSetAssignmentsList,
  parseMirrorUsagePoint,
  parseMirrorUsagePointList,
  serializeEndDevice,
  serializeDERControlResponse,
  serializeDERCapability,
  serializeDERStatus,
  serializeMirrorMeterReading,
  serializeMirrorUsagePoint,
  type Sep2List,
} from '@fortress-csip/protocol';
import { DEFAULT_TIMEOUT_MS } from './transport.js';
import { withRequestDeadline } from './request-deadline.js';
import { CsipProtocolError, type CsipResponse, type CsipTransport } from './types.js';
import type { SessionStore } from './session-store.js';
import type {
  CsipDer,
  CsipDerCapability,
  CsipDerControl,
  CsipDefaultDerControl,
  CsipDerCurve,
  CsipDerControlResponse,
  CsipDerProgram,
  CsipDerStatus,
  CsipDerStatusEncoding,
  CsipDeviceCapability,
  CsipEndDevice,
  CsipFunctionSetAssignments,
  CsipMirrorMeterReading,
  CsipMirrorUsagePoint,
} from './wire-types.js';

type ListParser<T> = (xml: string) => Sep2List<T>;

export interface DiscoveredList<T> {
  items: T[];
  pollRate?: number;
}

export interface EndDeviceFleetSnapshot {
  readonly capabilityHref: string;
  readonly endDeviceListHref: string;
  readonly capability: Readonly<CsipDeviceCapability>;
  readonly endDevices: readonly Readonly<CsipEndDevice>[];
}

const fleetSnapshotOwners = new WeakMap<EndDeviceFleetSnapshot, ResourceClient>();

export class CsipDiscoveryError extends CsipProtocolError {
  constructor(message: string) {
    super(message);
    this.name = 'CsipDiscoveryError';
  }
}

export interface ResourceClientOptions {
  onRead?: (href: string, xml: string) => void;
  transport: CsipTransport;
  store: SessionStore;
  maxPages?: number;
  maxItems?: number;
  maxPageItems?: number;
  /** Requested IEEE 2030.5 `l` value for an initial list link that omits one. */
  requestedPageItems?: number;
}

export const DEFAULT_MAX_LIST_PAGES = 2_048;
/** Supports 100,000 sites with both standard and extension MirrorUsagePoints. */
export const DEFAULT_MAX_LIST_ITEMS = 200_000;
export const DEFAULT_MAX_PAGE_ITEMS = 500;

export interface DerStatusOptions {
  /** Defaults to `legacy`, the original sandbox document. */
  encoding?: CsipDerStatusEncoding;
}

export class ResourceClient {
  readonly #onRead?: ResourceClientOptions['onRead'];
  readonly #transport: CsipTransport;
  readonly #store: SessionStore;
  readonly #maxPages: number;
  readonly #maxItems: number;
  readonly #maxPageItems: number;
  readonly #requestedPageItems: number;
  /** Cached inventory pages, so a registration can drop them before the next read. */
  readonly #listPages = new Map<string, Set<string>>();

  constructor(options: ResourceClientOptions) {
    this.#onRead = options.onRead;
    this.#transport = options.transport;
    this.#store = options.store;
    this.#maxPages = options.maxPages ?? DEFAULT_MAX_LIST_PAGES;
    this.#maxItems = options.maxItems ?? DEFAULT_MAX_LIST_ITEMS;
    this.#maxPageItems = options.maxPageItems ?? DEFAULT_MAX_PAGE_ITEMS;
    this.#requestedPageItems = options.requestedPageItems ?? DEFAULT_MAX_PAGE_ITEMS;
    if (!Number.isSafeInteger(this.#maxPages) || this.#maxPages <= 0) {
      throw new CsipDiscoveryError('maxPages must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.#maxItems) || this.#maxItems <= 0) {
      throw new CsipDiscoveryError('maxItems must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.#maxPageItems) || this.#maxPageItems <= 0) {
      throw new CsipDiscoveryError('maxPageItems must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.#requestedPageItems) || this.#requestedPageItems <= 0 || this.#requestedPageItems > this.#maxPageItems) {
      throw new CsipDiscoveryError('requestedPageItems must be a positive safe integer no greater than maxPageItems');
    }
  }

  get aggregatorLfdi(): string | undefined {
    return this.#transport.aggregatorLfdi;
  }

  canonicalHref(href: string): string {
    let target: URL;
    try {
      target = new URL(href, this.#transport.origin);
    } catch {
      throw new CsipDiscoveryError(`invalid CSIP resource link: ${href}`);
    }
    if (target.origin !== this.#transport.origin) {
      throw new CsipDiscoveryError(`cross-origin resource link is not allowed: ${target.origin}`);
    }
    if (target.username || target.password) {
      throw new CsipDiscoveryError('resource links must not contain URL credentials');
    }
    return target.href;
  }

  async invalidate(href: string): Promise<void> {
    const key = this.#listKey(href);
    const pages = this.#listPages.get(key);
    this.#listPages.delete(key);
    const keys = new Set([this.canonicalHref(href), key, ...(pages ?? [])]);
    await Promise.all([...keys].map(page => this.#store.removeResource(page)));
  }

  async deviceCapability(href: string): Promise<CsipDeviceCapability> {
    return this.#read(href, parseDeviceCapability);
  }

  /** Reads one immutable fleet inventory for explicit reuse inside a single caller-owned round. */
  async endDeviceFleet(href: string): Promise<EndDeviceFleetSnapshot> {
    const capabilityHref = this.canonicalHref(href);
    const capability = await this.deviceCapability(capabilityHref);
    if (!capability.EndDeviceListLink) {
      throw new CsipDiscoveryError('DeviceCapability does not provide EndDeviceListLink');
    }
    const endDeviceListHref = this.canonicalHref(capability.EndDeviceListLink);
    const endDevices = await this.endDevices(endDeviceListHref);
    for (const device of endDevices) Object.freeze(device);
    Object.freeze(endDevices);
    Object.freeze(capability);
    const snapshot: EndDeviceFleetSnapshot = Object.freeze({
      capabilityHref,
      endDeviceListHref,
      capability,
      endDevices,
    });
    fleetSnapshotOwners.set(snapshot, this);
    return snapshot;
  }

  /** Validates that a supplied snapshot belongs to this exact client and capability. */
  requireEndDeviceFleet(href: string, snapshot: EndDeviceFleetSnapshot): EndDeviceFleetSnapshot {
    if (fleetSnapshotOwners.get(snapshot) !== this) {
      throw new CsipDiscoveryError('EndDevice fleet snapshot belongs to a different ResourceClient');
    }
    const capabilityHref = this.canonicalHref(href);
    if (snapshot.capabilityHref !== capabilityHref) {
      throw new CsipDiscoveryError('EndDevice fleet snapshot belongs to a different DeviceCapability');
    }
    const advertisedList = snapshot.capability.EndDeviceListLink;
    if (!advertisedList || this.canonicalHref(advertisedList) !== snapshot.endDeviceListHref) {
      throw new CsipDiscoveryError('EndDevice fleet snapshot list binding is invalid');
    }
    return snapshot;
  }

  async endDevices(href: string): Promise<CsipEndDevice[]> {
    const pages = new Set<string>();
    this.#listPages.set(this.#listKey(href), pages);
    return (await this.#walkList(href, parseEndDeviceList, 'EndDeviceList', pages)).items;
  }

  async functionSetAssignments(href: string): Promise<CsipFunctionSetAssignments[]> {
    return (await this.#walkList(href, parseFunctionSetAssignmentsList, 'FunctionSetAssignmentsList')).items;
  }

  async derPrograms(href: string): Promise<CsipDerProgram[]> {
    const { items, pollRate } = await this.#walkList(href, parseDERProgramList, 'DERProgramList');
    return pollRate === undefined ? items : items.map(program => ({ ...program, listPollRate: pollRate }));
  }

  async derControls(href: string): Promise<DiscoveredList<CsipDerControl>> {
    return this.#walkList(href, parseDERControlList, 'DERControlList');
  }

  async defaultDerControl(href: string): Promise<CsipDefaultDerControl> {
    const control = await this.#read(href, parseDefaultDERControl);
    const { opModVoltVar, opModVoltWatt } = control.DERControlBase;
    if (opModVoltVar) this.canonicalHref(opModVoltVar);
    if (opModVoltWatt) this.canonicalHref(opModVoltWatt);
    return control;
  }

  async derCurve(href: string): Promise<CsipDerCurve> {
    return this.#read(href, parseDERCurve);
  }

  /** Reads every DERCurve of the DERCurveList a DERProgram links, page by page like the other lists. */
  async derCurves(href: string): Promise<CsipDerCurve[]> {
    return (await this.#walkList(href, parseDERCurveList, 'DERCurveList')).items;
  }

  async mirrorUsagePoints(href: string): Promise<CsipMirrorUsagePoint[]> {
    const pages = new Set<string>();
    this.#listPages.set(this.#listKey(href), pages);
    return (await this.#walkList(href, parseMirrorUsagePointList, 'MirrorUsagePointList', pages)).items;
  }

  async mirrorUsagePoint(href: string): Promise<CsipMirrorUsagePoint> {
    return this.#read(href, parseMirrorUsagePoint);
  }

  async derStatus(href: string, options: DerStatusOptions = {}): Promise<CsipDerStatus> {
    return this.#read(href, (xml) => parseDERStatus(xml, options));
  }

  /**
   * Registers a MirrorUsagePoint on the discovered MirrorUsagePointListLink and returns its canonical
   * Location. Requires 201 and a same-origin Location (relative Locations resolve against the request).
   * Cached list pages are dropped whatever the outcome, so the next inventory read sees the server state.
   */
  async registerMirrorUsagePoint(listHref: string, usagePoint: CsipMirrorUsagePoint): Promise<string> {
    const requestUrl = this.canonicalHref(listHref);
    let response: CsipResponse;
    try {
      response = await this.#request('POST', listHref, serializeMirrorUsagePoint(usagePoint, { schemaOrder: true }));
    } finally {
      await this.invalidate(listHref);
    }
    if (response.status !== 201) {
      throw new CsipProtocolError(
        `MirrorUsagePoint registration at ${requestUrl} returned ${response.status}, not 201`,
        response.status,
        response.body,
      );
    }
    const location = headerValue(response.headers, 'location');
    if (!location) {
      throw new CsipProtocolError(`MirrorUsagePoint registration at ${requestUrl} returned no Location`, response.status);
    }
    let resolved: string;
    try {
      resolved = new URL(location, requestUrl).href;
    } catch {
      throw new CsipDiscoveryError(`MirrorUsagePoint registration returned an invalid Location: ${location}`);
    }
    return this.canonicalHref(resolved);
  }

  /** POSTs one current reading to a registered MirrorUsagePoint. The update must return 204. */
  async postMirrorMeterReading(href: string, meterReading: CsipMirrorMeterReading): Promise<CsipResponse> {
    let response: CsipResponse;
    try {
      response = await this.#request('POST', href, serializeMirrorMeterReading(meterReading, { schemaOrder: true }));
    } finally {
      await this.#store.removeResource(this.canonicalHref(href));
    }
    if (response.status !== 204) {
      throw new CsipProtocolError(
        `MirrorMeterReading update at ${this.canonicalHref(href)} returned ${response.status}, not 204`,
        response.status,
        response.body,
      );
    }
    return response;
  }

  async ders(href: string): Promise<CsipDer[]> {
    return (await this.#walkList(href, parseDERList, 'DERList')).items;
  }

  async createEndDevice(listHref: string, lFDI: string): Promise<CsipResponse> {
    return this.#request('POST', listHref, serializeEndDevice({ lFDI }));
  }

  async deleteEndDevice(href: string): Promise<CsipResponse> {
    return this.#request('DELETE', href);
  }

  async postControlResponse(href: string, response: CsipDerControlResponse): Promise<CsipResponse> {
    return this.#request('POST', href, serializeDERControlResponse(response));
  }

  async postMirrorUsagePoint(href: string, usagePoint: CsipMirrorUsagePoint): Promise<CsipResponse> {
    return this.#request('POST', href, serializeMirrorUsagePoint(usagePoint));
  }

  async putDerStatus(href: string, status: CsipDerStatus, options: DerStatusOptions = {}): Promise<CsipResponse> {
    let response: CsipResponse;
    try {
      response = await this.#request('PUT', href, serializeDERStatus(status, options));
    } finally {
      await this.#store.removeResource(this.canonicalHref(href));
    }
    if (options.encoding === 'standard' && response.status !== 204) {
      throw new CsipProtocolError(
        `DERStatus update at ${this.canonicalHref(href)} returned ${response.status}, not 204`,
        response.status,
        response.body,
      );
    }
    return response;
  }

  async putDerCapability(href: string, capability: CsipDerCapability): Promise<CsipResponse> {
    return this.#request('PUT', href, serializeDERCapability(capability));
  }

  async #request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', href: string, body?: string, etag?: string) {
    this.canonicalHref(href);
    const transport = this.#transport;
    const result = await withRequestDeadline(method, href, transport.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal => {
      if (method === 'POST') return transport.post(href, body!, signal);
      if (method === 'PUT') return transport.put(href, body!, signal);
      return transport.request(method, href, { signal, ...(etag ? { headers: { 'if-none-match': etag } } : {}) });
    });
    if (method === 'GET' && result.status === 304) return result;
    if (!(result.status >= 200 && result.status < 300)) {
      throw new CsipProtocolError(`${method} ${href} failed with status ${result.status}`, result.status,
        result.body, headerValue(result.headers, 'content-type'));
    }
    return result;
  }

  async #read<T>(href: string, parser: (xml: string) => T): Promise<T> {
    const canonical = this.canonicalHref(href);
    const cached = await this.#store.loadResource(canonical);
    const response = await this.#request('GET', href, undefined, cached?.etag);
    let body: string;
    if (response.status === 304) {
      if (!cached) throw new CsipDiscoveryError(`received 304 without a cached representation for ${canonical}`);
      body = cached.body;
    } else {
      body = response.body;
    }
    let parsed: T;
    try {
      parsed = parser(body);
    } catch (error) {
      if (cached) await this.#store.removeResource(canonical);
      // Older stores may already contain an unparseable page. Retry once without its ETag.
      if (response.status === 304) return this.#read(href, parser);
      throw new CsipDiscoveryError(`invalid CSIP resource at ${canonical}: ${String((error as Error).message ?? error)}`);
    }
    const etag = response.headers.etag;
    if (response.status !== 304 && etag) await this.#store.saveResource(canonical, { etag, body });
    this.#onRead?.(canonical, body);
    return parsed;
  }

  #listKey(href: string): string {
    return this.canonicalHref(this.#initialListHref(href));
  }

  async #walkList<T extends { href?: string; mRID?: string; lFDI?: string }>(
    initialHref: string,
    parser: ListParser<T>,
    label: string,
    pages?: Set<string>,
  ): Promise<DiscoveredList<T>> {
    const visited = new Set<string>();
    try {
      return await this.#readPages(initialHref, parser, label, visited, pages);
    } catch (error) {
      await Promise.all([...visited].map(key => this.#store.removeResource(key)));
      throw error;
    }
  }

  async #readPages<T extends { href?: string; mRID?: string; lFDI?: string }>(
    initialHref: string,
    parser: ListParser<T>,
    label: string,
    visited: Set<string>,
    pages?: Set<string>,
  ): Promise<DiscoveredList<T>> {
    const identities = new Set<string>();
    const items: T[] = [];
    let expectedTotal: number | undefined;
    let pollRate: number | undefined;
    let href: string | undefined = this.#initialListHref(initialHref);
    while (href !== undefined) {
      const canonical = this.canonicalHref(href);
      if (visited.has(canonical)) throw new CsipDiscoveryError(`${label} pagination contains a link cycle at ${canonical}`);
      if (visited.size >= this.#maxPages) throw new CsipDiscoveryError(`${label} exceeded the ${this.#maxPages}-page limit`);
      visited.add(canonical);
      pages?.add(canonical);
      const page: Sep2List<T> = await this.#read(href, parser);
      if (page.items.length > this.#maxPageItems) {
        throw new CsipDiscoveryError(`${label} page exceeded the ${this.#maxPageItems}-item limit`);
      }
      if (page.pollRate !== undefined) {
        if (!Number.isSafeInteger(page.pollRate) || page.pollRate <= 0) {
          throw new CsipDiscoveryError(`${label} pollRate must be a positive safe integer`);
        }
        if (pollRate !== undefined && pollRate !== page.pollRate) {
          throw new CsipDiscoveryError(`${label} pollRate changed between pages`);
        }
        pollRate = page.pollRate;
      }
      if (!page.allOmitted) expectedTotal ??= page.all;
      if (page.all > this.#maxItems) {
        throw new CsipDiscoveryError(`${label} exceeded the ${this.#maxItems}-item limit`);
      }
      if (!page.allOmitted && page.all !== expectedTotal) {
        throw new CsipDiscoveryError(`${label} all metadata changed between pages`);
      }
      if (page.results !== page.items.length) {
        throw new CsipDiscoveryError(`${label} results metadata does not match its item count`);
      }
      if (visited.size > 1 || page.nextHref || page.items.length < page.all) {
        for (const item of page.items) {
          const id = item.lFDI === undefined ? item.mRID ?? item.href : tryNormalizeLfdi(item.lFDI);
          if (!id) continue;
          if (identities.has(id)) throw new CsipDiscoveryError(`${label} repeated an item during pagination`);
          identities.add(id);
        }
      }
      items.push(...page.items);
      if (items.length > this.#maxItems) {
        throw new CsipDiscoveryError(`${label} exceeded the ${this.#maxItems}-item limit`);
      }
      if (expectedTotal !== undefined && items.length > expectedTotal) {
        throw new CsipDiscoveryError(`${label} returned more items than its all metadata`);
      }
      if (items.length === expectedTotal) break;
      if (!page.items.length) {
        if (page.nextHref) throw new CsipDiscoveryError(`${label} has an empty continuation page`);
        break;
      }
      href = page.nextHref;
      if (!href && expectedTotal !== undefined) {
        const next = new URL(this.#listKey(initialHref));
        next.searchParams.set('s', String(items.length));
        href = next.pathname + next.search;
      }
    }
    if (expectedTotal !== undefined && items.length !== expectedTotal) {
      throw new CsipDiscoveryError(`${label} ended after ${items.length} of ${expectedTotal} advertised items`);
    }
    return { items, ...(pollRate !== undefined ? { pollRate } : {}) };
  }

  #initialListHref(href: string): string {
    const target = new URL(this.canonicalHref(href));
    if (!target.searchParams.has('l')) target.searchParams.set('l', String(this.#requestedPageItems));
    return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(href)
      ? target.href
      : `${target.pathname}${target.search}${target.hash}`;
  }
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const match = Object.keys(headers).find((key) => key.toLowerCase() === name);
  return match === undefined ? undefined : headers[match];
}
