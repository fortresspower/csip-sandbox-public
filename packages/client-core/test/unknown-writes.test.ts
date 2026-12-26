import { describe, expect, it } from 'vitest';
import { CsipNativeUnavailableError, CsipWriteUnknownError } from '../../tls-helper/src/supervisor.js';
import {
  ControlPoller,
  CsipTimeoutError,
  EndDeviceEnrollment,
  LifecycleResponder,
  MemorySessionStore,
  ResourceClient,
  TelemetryPublisher,
  type CsipRequestOptions,
  type CsipResponse,
  type CsipTransport,
  type TelemetrySample,
} from '../src/index.js';
import { controlXml, MemoryTransport } from './control-helpers.js';
import { DEVICE_ALPHA, MirrorServer, provisionedUsagePoint } from './mirror-server.js';

const T0 = 1_725_000_000;
const SAMPLE: TelemetrySample = { timestamp: T0, activePowerW: -3_000, status: { operationalMode: 2 } };

/** The server handles each write, then the first result for its method and path is lost. */
function losing<T extends CsipTransport>(server: T, error: () => Error, applies: (path: string) => boolean): T {
  const handle = server.request.bind(server);
  const lost = new Set<string>();
  server.request = async (method, href, options: CsipRequestOptions = {}): Promise<CsipResponse> => {
    const response = await handle(method, href, options);
    const path = new URL(href, server.origin).pathname;
    if (method === 'GET' || !applies(path) || lost.has(method + path)) return response;
    lost.add(method + path);
    throw error();
  };
  return server;
}

function telemetry(transport: CsipTransport) {
  return new TelemetryPublisher({
    resources: new ResourceClient({ transport, store: new MemorySessionStore() }),
    source: { read: async () => SAMPLE }, now: () => T0, staggerInitialRun: false,
  });
}

describe.each([
  ['timeout', () => new CsipTimeoutError('POST', '/', 100)],
  ['unknown result', () => new CsipWriteUnknownError(undefined)],
])('a write that arrived without a result: %s', (_name, error) => {
  it('keeps a reading and repeats it with the same identity', async () => {
    const server = losing(new MirrorServer(), error, path => path.startsWith('/graph/mups/'));
    const publisher = telemetry(server);
    const profiles = await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
    expect(await publisher.runDue(profiles)).toMatchObject({ retryableFailures: 1, quarantined: 0 });
    expect(publisher.diagnostics()).toEqual({ pending: 1, quarantine: [] });
    expect(await publisher.runDue(profiles)).toMatchObject({ queued: 0, sent: 1 });
    const [first, second, ...more] = server.updates();
    expect(second).toEqual(first);
    expect(more).toEqual([]);
    expect(publisher.diagnostics()).toEqual({ pending: 0, quarantine: [] });
  });

  it('keeps usage and status reports and repeats them with the same identity', async () => {
    const server = losing(new MirrorServer(), error, path => /^\/(provisioned|posting)\//.test(path));
    server.provisioned.push(provisionedUsagePoint('/provisioned/alpha', 'MUP-ALPHA', DEVICE_ALPHA));
    const publisher = telemetry(server);
    const profiles = await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA]));
    expect(await publisher.runDue(profiles)).toMatchObject({ retryableFailures: 2, quarantined: 0 });
    expect(await publisher.runDue(profiles)).toMatchObject({ queued: 0, sent: 2 });
    for (const method of ['POST', 'PUT']) {
      const [first, second, ...more] = server.requests.filter(request => request.method === method);
      expect(second).toEqual(first);
      expect(more).toEqual([]);
    }
    expect(publisher.diagnostics()).toEqual({ pending: 0, quarantine: [] });
  });

  it('keeps a control answer and repeats it with the same identity', async () => {
    const transport = losing(new MemoryTransport(), error, path => path === '/answers');
    transport.getBodies.set('/controls', () => controlXml({
      mRID: 'event', fixedW: -900, responseRequired: '02', replyTo: '/answers',
    }));
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport, store });
    const [intent] = (await new ControlPoller({ connectionId: 'connection', resources, store, now: () => 400 }).poll({
      valid: true,
      devices: [{ lFDI: DEVICE_ALPHA, programs: [{ mRID: 'program', primacy: 1, controlListHref: '/controls' }] }],
    })).intents;
    await store.saveControl({ ...(await store.loadControl(intent.internalEventId))!, admissionState: 'accepted' });
    const responder = new LifecycleResponder({ resources, store, now: () => 401 });
    await responder.recordOutcome(intent.internalEventId, 'completed');
    expect(await responder.flushResponses()).toMatchObject({ sent: 0, failed: 1 });
    expect(await store.listPendingResponses()).toHaveLength(1);
    expect(await responder.flushResponses()).toMatchObject({ sent: 1, failed: 0 });
    expect(await responder.flushResponses()).toMatchObject({ sent: 0, failed: 0 });
    const [first, second, ...more] = transport.requests.filter(({ method }) => method === 'POST');
    expect(second).toEqual(first);
    expect(more).toEqual([]);
  });

  it('finds a created device in the server list instead of creating it again', async () => {
    let created = false;
    class Devices extends MemoryTransport {
      override async request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', href: string, options: CsipRequestOptions = {}) {
        const response = await super.request(method, href, options);
        if (method === 'POST') created = true;
        return response;
      }
    }
    const transport = losing(new Devices(), error, path => path === '/devices');
    transport.getBodies.set('/capability', () =>
      '<DeviceCapability xmlns="urn:ieee:std:2030.5:ns" pollRate="30"><EndDeviceListLink href="/devices"/></DeviceCapability>');
    transport.getBodies.set('/devices', () => created
      ? `<EndDeviceList xmlns="urn:ieee:std:2030.5:ns" all="1" results="1"><EndDevice href="/devices/1"><lFDI>${DEVICE_ALPHA}</lFDI></EndDevice></EndDeviceList>`
      : '<EndDeviceList xmlns="urn:ieee:std:2030.5:ns" all="0" results="0"/>');
    const store = new MemorySessionStore();
    const enrollment = new EndDeviceEnrollment({ resources: new ResourceClient({ transport, store }), store });
    await expect(enrollment.reconcileMany('/capability', [DEVICE_ALPHA])).rejects.toMatchObject({ name: error().name });
    expect(await enrollment.reconcileMany('/capability', [DEVICE_ALPHA])).toMatchObject([{ href: '/devices/1' }]);
    expect(transport.requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
  });

  it('finds created reading definitions in the server list instead of creating them again', async () => {
    const server = losing(new MirrorServer(), error, path => path === '/graph/mups');
    const publisher = telemetry(server);
    const discover = () => publisher.discover('/graph/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
    const [profile] = await discover();
    expect(profile.readingRoutes).toHaveLength(4);
    expect(await discover()).toEqual([profile]);
    expect(server.registrations()).toHaveLength(4);
    expect(server.mirrors).toHaveLength(4);
  });
});

it('keeps work that was never sent while the transport is unavailable, and sends it once later', async () => {
  const server = new MirrorServer();
  const handle = server.request.bind(server);
  let available = true;
  server.request = async (method, href, options) => {
    if (method !== 'GET' && !available) throw new CsipNativeUnavailableError();
    return handle(method, href, options);
  };
  const publisher = telemetry(server);
  const discover = () => publisher.discover('/graph/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
  available = false;
  await expect(discover()).rejects.toMatchObject({ code: 'CSIP_NATIVE_UNAVAILABLE' });
  available = true;
  const profiles = await discover();
  expect(server.registrations()).toHaveLength(4);
  available = false;
  expect(await publisher.runDue(profiles)).toMatchObject({ queued: 2, sent: 0, retryableFailures: 2, quarantined: 0 });
  available = true;
  expect(await publisher.runDue(profiles)).toMatchObject({ queued: 0, sent: 2 });
  expect(server.updates()).toHaveLength(1);
  expect(server.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1);
});
