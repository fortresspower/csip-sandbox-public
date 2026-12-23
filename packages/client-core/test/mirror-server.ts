import { createHash } from 'node:crypto';
import {
  parseMirrorMeterReading,
  parseMirrorUsagePoint,
  serializeMirrorUsagePoint,
  type MirrorMeterReading,
  type MirrorUsagePoint,
} from '@fortress-csip/protocol';
import {
  CsipProtocolError,
  CsipRetryableServerError,
  type CsipRequestOptions,
  type CsipResponse,
  type CsipTransport,
} from '../src/index.js';
import type { RecordedRequest } from './control-helpers.js';

export const DEVICE_ALPHA = '1111111111111111111111111111111111111111';
export const DEVICE_BETA = '2222222222222222222222222222222222222222';

const NS = 'urn:ieee:std:2030.5:ns';

interface Mirror {
  href: string;
  usagePoint: MirrorUsagePoint;
  latest: Map<string, MirrorMeterReading>;
}

/**
 * In-memory IEEE 2030.5 server for MirrorUsagePoint registration: POST to the list returns 201 with a
 * Location, POST of a MirrorMeterReading to that Location returns 204, and GET reads it back. The list
 * carries ETags so client-side caching is exercised.
 */
export class MirrorServer implements CsipTransport {
  readonly origin = 'https://partner.example';
  readonly requests: (RecordedRequest & { status?: number })[] = [];
  readonly mirrors: Mirror[] = [];
  /** Pre-provisioned usage points listed before any registration. */
  readonly provisioned: string[] = [];
  /** postRate the server assigns to a registered usage point, by its description. */
  postRates = new Map<string, number>();
  /** Overrides the response to the next registration POSTs, in order. */
  registrationFaults: Array<'lose-after-create' | 'fail-before-create' | 'reject' | 'conflict' | 'no-location' | 'cross-origin' | 'relative'> = [];
  /** Usage point mRIDs hidden from the list until a registration POST names them (a lagging inventory). */
  hiddenFromList = new Set<string>();
  /** A fixed ETag for every GET, as a server that does not change it on writes would send. */
  fixedEtag?: string;
  /** Response status for reading updates. */
  updateStatus = 204;
  duplicateStatus = 409;
  readonly statuses = new Map<string, string>();
  #next = 1;

  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', href: string, options: CsipRequestOptions = {}): Promise<CsipResponse> {
    const url = new URL(href, this.origin);
    const entry: RecordedRequest & { status?: number } = { method, href: url.pathname, ...(options.body !== undefined ? { body: options.body } : {}) };
    this.requests.push(entry);
    try {
      const response = this.#handle(method, url, options);
      entry.status = response.status;
      return Promise.resolve(response);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  get(href: string): Promise<CsipResponse> { return this.request('GET', href); }
  post(href: string, body: string): Promise<CsipResponse> { return this.request('POST', href, { body }); }
  put(href: string, body: string): Promise<CsipResponse> { return this.request('PUT', href, { body }); }
  close(): void {}

  registrations(): (RecordedRequest & { status?: number })[] {
    return this.requests.filter((request) => request.method === 'POST' && request.href === '/graph/mups');
  }

  updates(): (RecordedRequest & { status?: number })[] {
    return this.requests.filter((request) => request.method === 'POST' && request.href.startsWith('/graph/mups/'));
  }

  mirrorAt(href: string): Mirror | undefined {
    return this.mirrors.find((mirror) => mirror.href === href);
  }

  #handle(method: string, url: URL, options: CsipRequestOptions): CsipResponse {
    const path = url.pathname;
    if (method === 'GET') {
      const body = this.#document(path);
      const etag = this.fixedEtag ?? `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
      if (options.headers?.['if-none-match'] === etag) return { status: 304, headers: { etag }, body: '' };
      return { status: 200, headers: { etag }, body };
    }
    if (method === 'POST' && path === '/graph/mups') return this.#register(options.body!);
    const mirror = this.mirrorAt(path);
    if (method === 'POST' && mirror) {
      const reading = parseMirrorMeterReading(options.body!);
      const known = [...mirror.usagePoint.MirrorMeterReadings, ...(mirror.usagePoint.MirrorMeterReadingDefinitions ?? [])]
        .some(({ mRID }) => mRID === reading.mRID);
      if (!known) throw new CsipProtocolError('unknown MirrorMeterReading', 422, '');
      mirror.latest.set(reading.mRID, reading);
      return { status: this.updateStatus, headers: {}, body: '' };
    }
    if (method === 'PUT') {
      this.statuses.set(path, options.body!);
      return { status: this.updateStatus, headers: {}, body: '' };
    }
    if (method === 'POST' && path.startsWith('/provisioned/')) return { status: 201, headers: {}, body: '' };
    throw new Error(`unexpected ${method} ${path}`);
  }

  #register(body: string): CsipResponse {
    const usagePoint = parseMirrorUsagePoint(body);
    this.hiddenFromList.delete(usagePoint.mRID);
    const fault = this.registrationFaults.shift();
    if (fault === 'fail-before-create') throw new CsipRetryableServerError('POST', '/graph/mups', 503, 'unavailable');
    if (fault === 'reject') throw new CsipProtocolError('POST /graph/mups failed with status 400', 400, 'rejected');
    const existing = this.mirrors.find((mirror) => mirror.usagePoint.mRID === usagePoint.mRID);
    if (existing && this.duplicateStatus === 204) return { status: 204, headers: { location: existing.href }, body: '' };
    if (existing || fault === 'conflict') throw new CsipProtocolError('POST /graph/mups failed with status 409', 409, 'exists');
    const href = `/graph/mups/${this.#next++}`;
    const postRate = this.postRates.get(usagePoint.description ?? '');
    this.mirrors.push({ href, usagePoint: { ...usagePoint, ...(postRate !== undefined ? { postRate } : {}) }, latest: new Map() });
    if (fault === 'lose-after-create') throw new CsipRetryableServerError('POST', '/graph/mups', 0, '');
    if (fault === 'no-location') return { status: 201, headers: {}, body: '' };
    if (fault === 'cross-origin') return { status: 201, headers: { location: `https://elsewhere.example${href}` }, body: '' };
    if (fault === 'relative') return { status: 201, headers: { Location: href.replace('/graph/', '') }, body: '' };
    return { status: 201, headers: { location: `${this.origin}${href}` }, body: '' };
  }

  #document(path: string): string {
    if (this.statuses.has(path)) return this.statuses.get(path)!;
    if (path === '/graph/capability') {
      return `<DeviceCapability xmlns="${NS}" pollRate="30"><EndDeviceListLink href="/graph/devices"/>`
        + '<MirrorUsagePointListLink href="/graph/mups"/></DeviceCapability>';
    }
    if (path === '/graph/devices') {
      return `<EndDeviceList xmlns="${NS}" all="2" results="2">`
        + `<EndDevice href="/graph/devices/alpha"><lFDI>${DEVICE_ALPHA}</lFDI><DERListLink href="/graph/ders/alpha"/></EndDevice>`
        + `<EndDevice href="/graph/devices/beta"><lFDI>${DEVICE_BETA}</lFDI><DERListLink href="/graph/ders/beta"/></EndDevice>`
        + '</EndDeviceList>';
    }
    const der = /^\/graph\/ders\/(alpha|beta)$/.exec(path);
    if (der) {
      return `<DERList xmlns="${NS}" all="1" results="1"><DER href="/graph/der/${der[1]}">`
        + `<DERStatusLink href="/posting/${der[1]}/status"/></DER></DERList>`;
    }
    if (path === '/graph/mups') {
      const listed = this.mirrors.filter((mirror) => !this.hiddenFromList.has(mirror.usagePoint.mRID));
      const items = [...this.provisioned, ...listed.map((mirror) => this.#usagePointXml(mirror, true))];
      return `<MirrorUsagePointList xmlns="${NS}" all="${items.length}" results="${items.length}">${items.join('')}</MirrorUsagePointList>`;
    }
    const mirror = this.mirrorAt(path);
    if (mirror) return this.#usagePointXml(mirror, false);
    throw new Error(`no fixture for ${path}`);
  }

  #usagePointXml(mirror: Mirror, listed: boolean): string {
    const definitions = mirror.usagePoint.MirrorMeterReadingDefinitions ?? [];
    const document = serializeMirrorUsagePoint({
      ...mirror.usagePoint,
      MirrorMeterReadings: definitions.flatMap((definition) => mirror.latest.has(definition.mRID)
        ? [{ ...definition, Reading: mirror.latest.get(definition.mRID)!.Reading }]
        : []),
      MirrorMeterReadingDefinitions: definitions.filter((definition) => !mirror.latest.has(definition.mRID)),
    });
    const body = document.replace(/^<\?xml[^>]*\?>\s*/, '');
    return listed
      ? body.replace(`<MirrorUsagePoint xmlns="${NS}">`, `<MirrorUsagePoint href="${mirror.href}">`)
      : body.replace(`<MirrorUsagePoint xmlns="${NS}">`, `<MirrorUsagePoint xmlns="${NS}" href="${mirror.href}">`);
  }
}

export function provisionedUsagePoint(href: string, mRID: string, lFDI: string, postRate = 300): string {
  return `<MirrorUsagePoint href="${href}"><mRID>${mRID}</mRID><postRate>${postRate}</postRate><deviceLFDI>${lFDI}</deviceLFDI></MirrorUsagePoint>`;
}
