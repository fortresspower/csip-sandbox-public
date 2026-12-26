import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CsipDiscoveryError,
  deviceLfdi,
  EndDeviceEnrollment,
  MemorySessionStore,
  ResourceClient,
} from '../src/index.js';
import { parseEndDevice } from '@fortress-csip/protocol';
import { link, readBody, startFixture, xml, type RunningFixture } from './fixture-server.js';

const LFDI = 'abcdef0123456789abcdef0123456789abcdef01';
const pathOf = (request: IncomingMessage): string => new URL(request.url ?? '/', 'http://fixture').pathname;

class CountingStore extends MemorySessionStore {
  batchWrites = 0;
  singleWrites = 0;

  override async saveEndDevice(device: Parameters<MemorySessionStore['saveEndDevice']>[0]): Promise<void> {
    this.singleWrites += 1;
    await super.saveEndDevice(device);
  }

  override async saveEndDevices(devices: Parameters<MemorySessionStore['saveEndDevices']>[0]): Promise<void> {
    this.batchWrites += 1;
    await super.saveEndDevices(devices);
  }
}

describe('in-band EndDevice enrollment', () => {
  const fixtures: RunningFixture[] = [];
  afterEach(async () => Promise.all(fixtures.splice(0).map((fixture) => fixture.close())));

  it('posts the IEEE 2030.5-2018 §§6.3.2–6.3.4 example in schema order with the creation time', async () => {
    const lFDI = '3e4f45ab31edfe5b67e343e5e4562e31984e23e5';
    let body = '';
    const fixture = await startFixture(async (request, response) => {
      body = await readBody(request);
      response.writeHead(201, { location: '/sep2/edev/1' }).end();
    });
    fixtures.push(fixture);
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_725_000_000_999);
    try {
      await resources.createEndDevice('/sep2/edev', lFDI);
    } finally {
      clock.mockRestore();
    }
    expect(body.replace(/>\s+</g, '><').trim()).toBe(xml('EndDevice',
      `<lFDI>${lFDI}</lFDI><sFDI>167261211391</sFDI><changedTime>1725000000</changedTime>`));
  });

  it.each([400, 403, 408, 503])('keeps the registration refusal details for HTTP %i', async (status) => {
    const contentType = 'application/sep+xml; charset=utf-8';
    const body = xml('Error', '<reasonCode>1</reasonCode>');
    const fixture = await startFixture((_request, response) => {
      response.writeHead(status, { 'Content-Type': contentType }).end(body);
    });
    fixtures.push(fixture);
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });
    await expect(resources.createEndDevice('/sep2/edev', LFDI)).rejects.toMatchObject({
      status, responseContentType: contentType, responseBody: body,
    });
  });

  it('coalesces concurrent reconciliation, persists Location, and later matches the list', async () => {
    let fixture!: RunningFixture;
    let registered = false;
    let postCount = 0;
    let deleteCount = 0;
    fixture = await startFixture(async (request: IncomingMessage, response: ServerResponse) => {
      if (pathOf(request) === `${fixture.prefix}/capability`) {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', `${fixture.prefix}/devices`), ' pollRate="30"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices` && request.method === 'GET') {
        const item = registered ? `<EndDevice href="${fixture.prefix}/devices/generated"><lFDI>${LFDI}</lFDI></EndDevice>` : '';
        response.end(xml('EndDeviceList', item, ` all="${registered ? 1 : 0}" results="${registered ? 1 : 0}"`));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices` && request.method === 'POST') {
        postCount += 1;
        expect(parseEndDevice(await readBody(request))).toEqual({ lFDI: LFDI });
        registered = true;
        response.writeHead(201, { location: `${fixture.prefix}/devices/generated` }).end();
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices/generated` && request.method === 'DELETE') {
        deleteCount += 1;
        registered = false;
        response.writeHead(204).end();
        return;
      }
      response.writeHead(404).end();
    });
    fixtures.push(fixture);
    const store = new MemorySessionStore();
    const enrollment = new EndDeviceEnrollment({
      resources: new ResourceClient({ transport: fixture.transport, store }),
      store,
    });

    const [first, concurrent] = await Promise.all([
      enrollment.reconcile(`${fixture.prefix}/capability`, LFDI),
      enrollment.reconcile(`${fixture.prefix}/capability`, LFDI),
    ]);
    expect(first).toEqual(concurrent);
    expect(first).toMatchObject({ lFDI: LFDI, href: `${fixture.prefix}/devices/generated`, eligible: true });
    expect(postCount).toBe(1);
    expect(await store.loadEndDevice(LFDI)).toEqual(first);

    expect(await enrollment.reconcile(`${fixture.prefix}/capability`, LFDI)).toEqual(first);
    expect(postCount).toBe(1);

    await enrollment.remove(LFDI);
    expect(deleteCount).toBe(1);
    expect(await store.loadEndDevice(LFDI)).toBeUndefined();
  });

  it.each(['single', 'fleet'])('recovers from a stale saved href and a concurrent server conflict (%s)', async mode => {
    let fixture!: RunningFixture;
    let registered = false;
    let postCount = 0;
    fixture = await startFixture(async (request, response) => {
      if (pathOf(request) === `${fixture.prefix}/capability`) {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', `${fixture.prefix}/devices`), ' pollRate="30"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices` && request.method === 'GET') {
        const item = registered ? `<EndDevice href="${fixture.prefix}/devices/winner"><lFDI>${LFDI}</lFDI></EndDevice>` : '';
        response.end(xml('EndDeviceList', item, ` all="${registered ? 1 : 0}" results="${registered ? 1 : 0}"`));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices` && request.method === 'POST') {
        postCount += 1;
        registered = true;
        response.writeHead(409).end();
        return;
      }
      response.writeHead(404).end();
    });
    fixtures.push(fixture);
    const store = new MemorySessionStore();
    await store.saveEndDevice({ lFDI: LFDI, href: `${fixture.prefix}/devices/stale`, eligible: true });
    const enrollment = new EndDeviceEnrollment({
      resources: new ResourceClient({ transport: fixture.transport, store }),
      store,
    });

    const capability = `${fixture.prefix}/capability`;
    const winner = { href: `${fixture.prefix}/devices/winner`, eligible: true };
    if (mode === 'fleet') {
      const result = await enrollment.reconcileFleet(capability, [LFDI]);
      expect(result.devices).toMatchObject([winner]);
      expect(result.failures).toBeUndefined();
    } else {
      await expect(enrollment.reconcile(capability, LFDI)).resolves.toMatchObject(winner);
    }
    expect(postCount).toBe(1);
  });

  it.each([400, 401, 403, 409, 422, 429, 201, 204])('isolates a failed fleet creation with HTTP %i', async status => {
    const refused = 'a'.repeat(40);
    const created = 'b'.repeat(40);
    const visible = [LFDI];
    const posts: string[] = [];
    let reads = 0;
    const fixture = await startFixture(async (request, response) => {
      if (pathOf(request) === '/cap') {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', '/devices'), ' pollRate="30"'));
      } else if (request.method === 'GET') {
        reads++;
        response.end(xml('EndDeviceList', visible.map(id =>
          `<EndDevice href="/devices/${id}"><lFDI>${id}</lFDI></EndDevice>`).join('')));
      } else {
        const { lFDI } = parseEndDevice(await readBody(request));
        posts.push(lFDI);
        if (lFDI === refused) {
          response.writeHead(status).end('response text');
        } else {
          visible.push(lFDI);
          response.writeHead(201, { location: `/devices/${lFDI}` }).end();
        }
      }
    });
    fixtures.push(fixture);
    const store = new CountingStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });
    const enrollment = new EndDeviceEnrollment({ resources, store, concurrency: 1 });
    const targets = [LFDI, refused, created];
    const result = await enrollment.reconcileFleet('/cap', targets);
    expect(result.failures).toEqual([{ lFDI: refused, status }]);
    expect(result.devices.map(d => d.lFDI)).toEqual([LFDI, created]);
    expect(result.snapshot.endDevices.map(d => d.lFDI)).toEqual(visible);
    expect(result.inventoryChanged).toBe(true);
    expect(posts).toEqual([refused, created]);
    expect(reads).toBe(2);
    expect(store.batchWrites).toBe(1);
    expect(await store.loadEndDevice(refused)).toBeUndefined();
    const next = await enrollment.reconcileFleet('/cap', targets, { snapshot: result.snapshot });
    expect(next.inventoryChanged).toBe(false);
    const refreshed = status === 409 || status === 201 || status === 204;
    if (refreshed) expect(next.snapshot).not.toBe(result.snapshot);
    else expect(next.snapshot).toBe(result.snapshot);
    expect(next.failures).toEqual(result.failures);
    expect(posts).toEqual([refused, created, refused]);
    expect(reads).toBe(refreshed ? 3 : 2);
  });

  it.each([408, 503, 'broken list'])('keeps %s as a fleet error', async fault => {
    const fixture = await startFixture((request, response) => {
      if (pathOf(request) === '/cap') {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', '/devices'), ' pollRate="30"'));
      } else if (request.method === 'GET') {
        response.end(fault === 'broken list' ? '<broken' : xml('EndDeviceList', ''));
      } else {
        response.writeHead(Number(fault)).end();
      }
    });
    fixtures.push(fixture);
    const store = new CountingStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });
    const enrollment = new EndDeviceEnrollment({ resources, store });
    await expect(enrollment.reconcileFleet('/cap', [LFDI])).rejects.toMatchObject(
      fault === 'broken list' ? { name: 'CsipDiscoveryError' } : { status: fault },
    );
    expect(store.batchWrites).toBe(0);
  });

  it('refreshes a changed fleet snapshot, reuses an unchanged one, and rejects invalid bindings', async () => {
    const lFDIs = Array.from({ length: 12 }, (_, index) => index.toString(16).padStart(40, '0'));
    const registered = new Set<string>();
    let fixture!: RunningFixture;
    let listReads = 0;
    let requestedStart: string | null = null;
    let requestedLimit: string | null = null;
    let activePosts = 0;
    let maxActivePosts = 0;
    fixture = await startFixture(async (request, response) => {
      if (pathOf(request) === `${fixture.prefix}/capability`) {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', `${fixture.prefix}/devices?s=0`), ' pollRate="30"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices` && request.method === 'GET') {
        listReads += 1;
        const target = new URL(request.url ?? '/', 'http://fixture');
        requestedStart = target.searchParams.get('s');
        requestedLimit = target.searchParams.get('l');
        const items = [...registered]
          .map((lFDI) => `<EndDevice href="${fixture.prefix}/devices/${lFDI}"><lFDI>${lFDI}</lFDI></EndDevice>`)
          .join('');
        response.end(xml('EndDeviceList', items, ` all="${registered.size}" results="${registered.size}"`));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices` && request.method === 'POST') {
        activePosts += 1;
        maxActivePosts = Math.max(maxActivePosts, activePosts);
        const { lFDI } = parseEndDevice(await readBody(request));
        await new Promise((resolve) => setTimeout(resolve, 3));
        registered.add(lFDI);
        activePosts -= 1;
        response.writeHead(201, { location: `${fixture.prefix}/devices/${lFDI}` }).end();
        return;
      }
      response.writeHead(404).end();
    });
    fixtures.push(fixture);
    const store = new CountingStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });
    const enrollment = new EndDeviceEnrollment({
      resources,
      store,
      concurrency: 3,
    });

    const emptySnapshot = await resources.endDeviceFleet(`${fixture.prefix}/capability`);
    const changed = await enrollment.reconcileFleet(`${fixture.prefix}/capability`, lFDIs, { snapshot: emptySnapshot });
    expect(changed.devices).toHaveLength(lFDIs.length);
    expect(changed.inventoryChanged).toBe(true);
    expect(changed.snapshot).not.toBe(emptySnapshot);
    expect(changed.snapshot.endDevices).toHaveLength(lFDIs.length);
    expect(listReads).toBe(2);
    expect(requestedStart).toBe('0');
    expect(requestedLimit).toBe('500');
    expect(maxActivePosts).toBeGreaterThan(1);
    expect(maxActivePosts).toBeLessThanOrEqual(3);
    expect(registered.size).toBe(lFDIs.length);
    expect(store.batchWrites).toBe(1);
    expect(store.singleWrites).toBe(0);

    const unchanged = await enrollment.reconcileFleet(`${fixture.prefix}/capability`, lFDIs, { snapshot: changed.snapshot });
    expect(unchanged.inventoryChanged).toBe(false);
    expect(unchanged.snapshot).toBe(changed.snapshot);
    expect(listReads).toBe(2);
    expect(store.batchWrites).toBe(2);
    expect(store.singleWrites).toBe(0);

    await expect(enrollment.reconcileFleet(`${fixture.prefix}/other-capability`, lFDIs, { snapshot: changed.snapshot }))
      .rejects.toThrow(/different DeviceCapability/i);
    const otherStore = new MemorySessionStore();
    const otherEnrollment = new EndDeviceEnrollment({
      resources: new ResourceClient({ transport: fixture.transport, store: otherStore }),
      store: otherStore,
    });
    await expect(otherEnrollment.reconcileFleet(`${fixture.prefix}/capability`, lFDIs, { snapshot: changed.snapshot }))
      .rejects.toThrow(/different ResourceClient/i);
  });

  it('adopts uppercase EndDevice lFDI alongside an aggregator EndDevice without re-registering', async () => {
    const aggregatorLfdi = 'aaaa000000000000000000000000000000004444';
    const childLfdi = deviceLfdi('partner-synthetic', 'site-49');
    let fixture!: RunningFixture;
    let postCount = 0;
    fixture = await startFixture(async (request, response) => {
      if (pathOf(request) === `${fixture.prefix}/sep2/dcap`) {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', `${fixture.prefix}/sep2/edev`), ' pollRate="300"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/sep2/edev` && request.method === 'GET') {
        const aggregator = `<EndDevice href="${fixture.prefix}/sep2/edev/44" subscribable="0"><sFDI>100000000044</sFDI><lFDI>${aggregatorLfdi.toUpperCase()}</lFDI>${link('RegistrationLink', `${fixture.prefix}/sep2/edev/44/rg`)}</EndDevice>`;
        const child = `<EndDevice href="${fixture.prefix}/sep2/edev/49" subscribable="0"><sFDI>100000000049</sFDI><lFDI>${childLfdi.toUpperCase()}</lFDI>${link('FunctionSetAssignmentsListLink', `${fixture.prefix}/sep2/edev/49/fsa`)}${link('DERListLink', `${fixture.prefix}/sep2/edev/49/der`)}</EndDevice>`;
        response.end(xml('EndDeviceList', `${aggregator}${child}`, ' all="2" results="2"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/sep2/edev` && request.method === 'POST') {
        postCount += 1;
      }
      response.writeHead(404).end();
    });
    fixtures.push(fixture);
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });
    const enrollment = new EndDeviceEnrollment({ resources, store });

    const single = await enrollment.reconcile(`${fixture.prefix}/sep2/dcap`, childLfdi);
    expect(single).toEqual({
      lFDI: childLfdi,
      href: `${fixture.prefix}/sep2/edev/49`,
      eligible: true,
    });

    const fleet = await resources.endDeviceFleet(`${fixture.prefix}/sep2/dcap`);
    const reconciled = await enrollment.reconcileFleet(`${fixture.prefix}/sep2/dcap`, [childLfdi], { snapshot: fleet });
    expect(reconciled.inventoryChanged).toBe(false);
    expect(reconciled.devices).toEqual([single]);
    expect(postCount).toBe(0);
  });

  it('reconciles a newly enrolled child when refreshed EndDeviceList returns uppercase lFDI alongside aggregator', async () => {
    const aggregatorLfdi = 'aaaa000000000000000000000000000000004444';
    const childLfdi = deviceLfdi('partner-synthetic', 'site-50');
    let enrolled = false;
    let fixture!: RunningFixture;
    fixture = await startFixture(async (request, response) => {
      if (pathOf(request) === `${fixture.prefix}/sep2/dcap`) {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', `${fixture.prefix}/sep2/edev`), ' pollRate="300"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/sep2/edev` && request.method === 'GET') {
        const aggregator = `<EndDevice href="${fixture.prefix}/sep2/edev/44"><lFDI>${aggregatorLfdi.toUpperCase()}</lFDI></EndDevice>`;
        const child = enrolled
          ? `<EndDevice href="${fixture.prefix}/sep2/edev/50"><lFDI>${childLfdi.toUpperCase()}</lFDI></EndDevice>`
          : '';
        response.end(xml('EndDeviceList', `${aggregator}${child}`, ` all="${enrolled ? 2 : 1}" results="${enrolled ? 2 : 1}"`));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/sep2/edev` && request.method === 'POST') {
        expect(parseEndDevice(await readBody(request))).toEqual({ lFDI: childLfdi });
        enrolled = true;
        response.writeHead(201, { location: `${fixture.prefix}/sep2/edev/50` }).end();
        return;
      }
      response.writeHead(404).end();
    });
    fixtures.push(fixture);
    const store = new MemorySessionStore();
    const enrollment = new EndDeviceEnrollment({
      resources: new ResourceClient({ transport: fixture.transport, store }),
      store,
    });

    const result = await enrollment.reconcileFleet(`${fixture.prefix}/sep2/dcap`, [childLfdi]);
    expect(result.inventoryChanged).toBe(true);
    expect(result.devices).toEqual([{
      lFDI: childLfdi,
      href: `${fixture.prefix}/sep2/edev/50`,
      eligible: true,
    }]);
  });

  it('rejects case-insensitive duplicate LFDIs in EndDeviceList during enrollment', async () => {
    let fixture!: RunningFixture;
    fixture = await startFixture((request, response) => {
      if (pathOf(request) === `${fixture.prefix}/capability`) {
        response.end(xml('DeviceCapability', link('EndDeviceListLink', `${fixture.prefix}/devices`), ' pollRate="30"'));
        return;
      }
      if (pathOf(request) === `${fixture.prefix}/devices`) {
        const lower = `<EndDevice href="${fixture.prefix}/devices/1"><lFDI>${LFDI}</lFDI></EndDevice>`;
        const upper = `<EndDevice href="${fixture.prefix}/devices/2"><lFDI>${LFDI.toUpperCase()}</lFDI></EndDevice>`;
        response.end(xml('EndDeviceList', `${lower}${upper}`, ' all="2" results="2"'));
        return;
      }
      response.writeHead(404).end();
    });
    fixtures.push(fixture);
    const store = new MemorySessionStore();
    const enrollment = new EndDeviceEnrollment({
      resources: new ResourceClient({ transport: fixture.transport, store }),
      store,
    });

    await expect(enrollment.reconcile(`${fixture.prefix}/capability`, LFDI))
      .rejects.toBeInstanceOf(CsipDiscoveryError);
  });
});
