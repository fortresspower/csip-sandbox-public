import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { AssignmentDiscovery, ControlPoller, CsipProtocolError, CsipSession, EndDeviceEnrollment, MemorySessionStore, ResourceClient, type CsipResponse } from '../src/index.js';
import { controlXml, MemoryTransport } from './control-helpers.js';

const [a, b, c] = ['a', 'b', 'c'].map(x => x.repeat(40));
function list(name: string, items: string[], all = items.length) {
  return `<${name} xmlns="urn:ieee:std:2030.5:ns" all="${all}" results="${items.length}">${items.join('')}</${name}>`;
}

function setup(now = () => 250) {
  const transport = new MemoryTransport();
  const store = new MemorySessionStore();
  const resources = new ResourceClient({ transport, store });
  const options = { resources, store, now };
  const discovery = new AssignmentDiscovery(options);
  const poller = new ControlPoller({ ...options, connectionId: 'test' });
  const bodies = transport.getBodies;
  bodies.set('/cap', () => '<DeviceCapability pollRate="300" xmlns="urn:ieee:std:2030.5:ns"><EndDeviceListLink href="/devices"/></DeviceCapability>');
  const devices = [a, b, c];
  bodies.set('/devices', () => list('EndDeviceList', devices.map(id =>
    `<EndDevice href="/d/${id[0]}"><lFDI>${id}</lFDI><FunctionSetAssignmentsListLink href="/f/${id[0]}"/></EndDevice>`)));
  for (const id of devices) {
    const group = id === c ? 'other' : 'shared';
    bodies.set('/f/' + id[0], () => list('FunctionSetAssignmentsList', [
      `<FunctionSetAssignments><mRID>f</mRID><DERProgramListLink href="/p/${group}"/></FunctionSetAssignments>`,
    ]));
    bodies.set('/p/' + group, () => list('DERProgramList', [
      `<DERProgram><mRID>${group}</mRID><primacy>1</primacy><DERControlListLink href="/e/${group}"/></DERProgram>`,
    ]));
    bodies.set('/e/' + group, () => controlXml({ mRID: group, fixedW: 100, replyTo: '/reply', responseRequired: '03' }));
  }
  const discover = (known = [a, b, c]) => discovery.reconcile('/cap', new Set(known));
  const round = async () => poller.poll(await discover());
  async function accept() {
    await round();
    for (const control of await store.listControls()) await store.saveControl({ ...control, admissionState: 'accepted' });
  }
  return { accept, round, devices, discover, store, bodies, transport, resources, poller };
}

it('matches a 0.7.1 fingerprint after a priority change and still checks material fields', async () => {
  const { accept, store, discover, poller, resources, transport } = setup();
  await store.saveEndDevice({ lFDI: a, href: '/d/a', eligible: true });
  await new EndDeviceEnrollment({ resources, store }).reconcile('/cap', a);
  await accept();
  const [record] = await store.listControls();
  const { programMrid, programPrimacy, wireMrid, creationTime, interval, control, replyTo, responseRequired } = record.intent;
  const legacy = createHash('sha256').update(JSON.stringify({
    programMrid, programPrimacy, wireMrid, creationTime, interval, control, replyTo, responseRequired,
  })).digest('hex');
  await store.saveControl({ ...record, materialFingerprint: legacy });
  const snapshot = await discover();
  for (const device of snapshot.devices) device.programs[0].primacy = 9;
  const session = new CsipSession({
    connectionId: 'test', resources, store, now: () => 250,
    sink: {
      async dispatch() { throw new Error('unexpected dispatch'); },
      async reconcile() { throw new Error('unexpected reconciliation'); },
      async updateLifecycle() { throw new Error('unexpected lifecycle update'); },
    },
  });
  expect(await session.runOnce(snapshot)).toMatchObject({
    delivered: [], lifecycleUpdates: [], failedDeliveries: 0, responses: { sent: 0, failed: 0 },
  });
  expect(transport.requests.every(request => request.method === 'GET')).toBe(true);
  expect(await store.listPendingResponses()).toEqual([]);
  expect(record.materialFingerprint).toBe(legacy);
  await store.saveControl({ ...record, materialFingerprint: 'invalid' });
  expect((await poller.poll(snapshot)).rejectedControlMrids).toEqual([wireMrid]);
});

it.each(['removed', 'deleted'])('cancels only the %s recipient, once, then the remaining recipient', async mode => {
  const { accept, round, devices, bodies, store } = setup();
  await accept();
  if (mode === 'deleted') devices.shift();
  else bodies.set('/f/a', () => list('FunctionSetAssignmentsList', []));
  expect((await round()).lifecycleUpdates).toMatchObject([{ assignedLFDIs: [a] }]);
  expect((await store.listPendingResponses()).map(x => x.response.endDeviceLFDI)).toEqual([a]);
  expect((await round()).lifecycleUpdates).toEqual([]);
  bodies.delete('/e/shared');
  expect((await round()).lifecycleUpdates).toEqual([]);
  bodies.set('/e/shared', () => list('DERControlList', []));
  expect((await round()).lifecycleUpdates).toMatchObject([{ assignedLFDIs: [b] }]);
  expect(await store.listPendingLifecycleEffects()).toHaveLength(2);
});

it.each(['/f/a', '/p/shared', '/e/shared'])('isolates failures at %s across rounds', async path => {
  const { accept, round, bodies, transport } = setup();
  await accept();
  const good = bodies.get(path)!;
  bodies.set(path, () => '<broken');
  bodies.set('/e/other', () => list('DERControlList', []));
  const result = await round();
  expect(result.unresolvedLFDIs).toEqual(path === '/f/a' ? [a] : [a, b]);
  expect(result.lifecycleUpdates).toMatchObject([{ assignedLFDIs: [c] }]);
  expect(transport.requests.filter(r => r.href === path)).toHaveLength(2);
  expect((await round()).lifecycleUpdates).toEqual([]);
  bodies.set(path, good);
  expect(await round()).toMatchObject({ intents: [], lifecycleUpdates: [] });
});

it('freezes the last known group on the first observation of a future event', async () => {
  const { discover, round, bodies } = setup(() => 100);
  await discover();
  const good = bodies.get('/f/a')!;
  bodies.delete('/f/a');
  expect((await round()).intents.map(i => i.assignedLFDIs)).toEqual([[b, a], [c]]);
  bodies.set('/f/a', good);
  expect((await round()).intents.map(i => i.assignedLFDIs)).toEqual([]);
});

it('names unknown devices without traversing them', async () => {
  const { discover, transport } = setup();
  const snapshot = await discover([a, b]);
  expect(snapshot.unknownLFDIs).toEqual([c]);
  expect(snapshot.devices.map(d => d.lFDI)).toEqual([a, b]);
  expect(transport.requests.every(r => r.method === 'GET' && r.href !== '/f/c')).toBe(true);
});

it('skips assignments without a program list', async () => {
  const { discover, bodies } = setup();
  bodies.set('/f/a', () => list('FunctionSetAssignmentsList', ['<FunctionSetAssignments><mRID>f</mRID></FunctionSetAssignments>']));
  expect((await discover()).devices[0]).toEqual({ lFDI: a, href: '/d/a', programs: [] });
});

it('keeps a program without a control list and polls no events for it', async () => {
  const { discover, bodies, poller } = setup();
  bodies.set('/p/shared', () => list('DERProgramList', ['<DERProgram><mRID>p</mRID><primacy>2</primacy></DERProgram>']));
  const snapshot = await discover();
  expect(snapshot.devices[0].programs).toMatchObject([{ mRID: 'p' }]);
  expect((await poller.poll(snapshot)).intents.map(i => i.assignedLFDIs)).toEqual([[c]]);
});

it('advances by the actual page size and preserves the query', async () => {
  const { resources, transport } = setup();
  const offsets: number[] = [];
  transport.request = async (_, href) => {
    const params = new URL(href, transport.origin).searchParams;
    expect(params.get('l')).toBe('8');
    expect(params.get('filter')).toBe('1');
    const s = Number(params.get('s'));
    offsets.push(s);
    return { status: 200, headers: {}, body: list('FunctionSetAssignmentsList',
      [`<FunctionSetAssignments><mRID>${s}</mRID></FunctionSetAssignments>`], 3) };
  };
  expect(await resources.functionSetAssignments('/list?l=8&filter=1')).toHaveLength(3);
  expect(offsets).toEqual([0, 1, 2]);
});

it.each(['empty', 'changed', 'repeated'])('rejects %s continuation without looping', async mode => {
  const { resources, bodies, transport } = setup();
  let count = 0;
  bodies.set('/list', () => {
    count++;
    return list('FunctionSetAssignmentsList', count > 1 && mode === 'empty' ? [] :
      ['<FunctionSetAssignments><mRID>f</mRID></FunctionSetAssignments>'], count > 1 && mode === 'changed' ? 3 : 2);
  });
  await expect(resources.functionSetAssignments('/list')).rejects.toThrow();
  expect(transport.requests).toHaveLength(2);
});

it('retries a malformed page unconditionally even with the same ETag', async () => {
  const { resources, transport } = setup();
  let count = 0;
  transport.request = async (_, __, options) => ({
    status: options?.headers ? 304 : 200, headers: { etag: 'same' },
    body: ++count === 1 ? '<broken' : list('DERControlList', []),
  });
  await expect(resources.derControls('/list')).rejects.toThrow();
  expect(await resources.derControls('/list')).toEqual({ items: [] });
  expect(count).toBe(2);
});

it('evicts a malformed 0.7.1 cached page on a 304 and retries once', async () => {
  const { resources, transport, store } = setup();
  const key = resources.canonicalHref('/list?l=500');
  await store.saveResource(key, { etag: 'same', body: '<broken' });
  const good = list('DERControlList', []);
  transport.request = async (_, __, options) => ({
    status: options?.headers ? 304 : 200, headers: { etag: 'same' }, body: good,
  });
  expect(await resources.derControls('/list')).toEqual({ items: [] });
  expect(await store.loadResource(key)).toEqual({ etag: 'same', body: good });
});

it('leaves previously known devices alone when they are outside the caller inventory', async () => {
  const { accept, discover, poller, store } = setup();
  await accept();
  expect((await poller.poll(await discover([b, c]))).lifecycleUpdates).toEqual([]);
  expect(await store.listPendingResponses()).toEqual([]);
});

it.each(['accepted', 'not-admitted'] as const)('remembers a partial departure across restart when admission was %s', async outcome => {
  const { discover, devices, store, resources, transport } = setup();
  devices.pop();
  const dispatches: string[][] = [];
  const reconciliations: string[][] = [];
  const cancellations: string[][] = [];
  const session = () => new CsipSession({
    connectionId: 'test', store, resources, now: () => 250,
    sink: {
      async dispatch(intent) {
        dispatches.push(intent.assignedLFDIs);
        if (dispatches.length === 1) throw new Error('admission unknown');
        return { status: 'accepted' };
      },
      async reconcile(intent) {
        reconciliations.push(intent.assignedLFDIs);
        if (reconciliations.length === 1) throw new Error('lookup unavailable');
        return { status: outcome };
      },
      async updateLifecycle(update) { cancellations.push(update.assignedLFDIs); },
    },
  });
  const first = session();
  expect((await first.runOnce(await discover())).failedDeliveries).toBe(1);
  devices.shift();
  expect((await first.runOnce(await discover())).failedDeliveries).toBe(1);
  expect(transport.requests.filter(r => r.method === 'POST')).toEqual([]);
  devices.unshift(a);
  const restarted = session();
  expect((await restarted.runOnce(await discover())).failedDeliveries).toBe(0);
  await restarted.runOnce(await discover());
  expect(reconciliations).toEqual([[a, b], [a, b]]);
  expect(dispatches).toEqual(outcome === 'accepted' ? [[a, b]] : [[a, b], [b]]);
  expect(cancellations).toEqual(outcome === 'accepted' ? [[a]] : []);
  const posts = transport.requests.filter(r => r.method === 'POST');
  expect(posts.filter(r => r.body?.includes('<status>6</status>')).map(r => r.body?.includes(a)))
    .toEqual([true]);
  expect(posts).toHaveLength(outcome === 'accepted' ? 3 : 2);
  expect((await store.listControls())[0]).toMatchObject({
    admissionState: 'accepted', lastStatus: 0, intent: { assignedLFDIs: [b] },
  });
});

it.each(['/f/a', '/p/extra', '/e/extra'])('never delays new events during ten failed reads of %s', async path => {
  let now = 100;
  const { devices, round, bodies, discover } = setup(() => now);
  devices.pop();
  bodies.set('/f/a', () => list('FunctionSetAssignmentsList', ['shared', 'extra'].map(group =>
    `<FunctionSetAssignments><mRID>${group}</mRID><DERProgramListLink href="/p/${group}"/></FunctionSetAssignments>`)));
  bodies.set('/p/extra', () => list('DERProgramList', [
    '<DERProgram><mRID>extra</mRID><primacy>2</primacy><DERControlListLink href="/e/extra"/></DERProgram>',
  ]));
  bodies.set('/e/extra', () => list('DERControlList', []));
  await discover();
  const good = bodies.get(path)!;
  bodies.delete(path);
  const events: string[] = [];
  bodies.set('/e/shared', () => list('DERControlList', events));
  for (let n = 1; n <= 10; n++) {
    const xml = controlXml({ mRID: 'event' + n, fixedW: 100 });
    events.push(xml.slice(xml.indexOf('<DERControl '), xml.indexOf('</DERControlList>')));
    const result = await round();
    expect(result.unresolvedLFDIs).toEqual([a]);
    const expected = ['event' + n];
    expect(result.intents.map(i => i.wireMrid)).toEqual(expected);
    for (const intent of result.intents) expect(intent.assignedLFDIs.sort()).toEqual([a, b]);
  }
  now = 250;
  bodies.set(path, good);
  expect(await round()).toMatchObject({ intents: [], lifecycleUpdates: [] });
});

it.each([
  [140, undefined], [139, undefined], [170, 30], [169, 30], [250, 30],
] as const)('uses readable recipients immediately at time %i with rate %s', async (now, pollRate) => {
  const { discover, round, bodies, devices } = setup(() => now);
  devices.pop();
  await discover();
  bodies.delete('/f/a');
  bodies.set('/e/shared', () => controlXml({ mRID: 'shared', fixedW: 100, pollRate }));
  expect((await round()).intents.map(i => i.assignedLFDIs.sort())).toEqual([[a, b]]);
});

it('delivers a previously stored pending intent despite a failed assignment read', async () => {
  const { discover, round, store, resources, devices, bodies } = setup();
  devices.pop();
  await round();
  bodies.delete('/f/a');
  const session = new CsipSession({
    connectionId: 'test', store, resources, now: () => 250,
    sink: {
      async dispatch() { return { status: 'accepted' }; },
      async reconcile() { throw new Error('unexpected reconciliation'); },
      async updateLifecycle() {},
    },
  });
  const result = await session.runOnce(await discover());
  expect(result.delivered.map(i => i.assignedLFDIs)).toEqual([[a, b]]);
  expect(result.unresolvedLFDIs).toEqual([a]);
});

it.each([2, 3, 4])('applies explicit status %i to the entire admitted group once', async currentStatus => {
  const { accept, round, bodies, store } = setup();
  await accept();
  const good = bodies.get('/f/a')!;
  bodies.delete('/f/a');
  bodies.set('/e/shared', () => controlXml({
    mRID: 'shared', fixedW: 100, replyTo: '/reply', responseRequired: '03', currentStatus,
  }));
  expect((await round()).lifecycleUpdates).toMatchObject([{
    assignedLFDIs: [a, b], kind: currentStatus === 4 ? 'superseded' : 'cancelled',
  }]);
  bodies.set('/f/a', good);
  expect((await round()).lifecycleUpdates).toEqual([]);
  expect((await store.listPendingResponses()).map(({ response }) => [response.endDeviceLFDI, response.status]))
    .toEqual([[a, currentStatus === 4 ? 7 : 6], [b, currentStatus === 4 ? 7 : 6]]);
});

it('does not retarget an event when different devices fail in successive rounds', async () => {
  const { discover, round, bodies, devices } = setup(() => 100);
  devices.pop();
  await discover();
  const good = bodies.get('/f/a')!;
  bodies.delete('/f/a');
  expect((await round()).intents.map(i => i.assignedLFDIs.sort())).toEqual([[a, b]]);
  bodies.set('/f/a', good);
  bodies.delete('/f/b');
  expect((await round()).intents).toEqual([]);
});

it('honors explicit cancellation even when another control list failed for every recipient', async () => {
  const { discover, accept, bodies, poller, devices } = setup();
  devices.pop();
  await accept();
  const snapshot = await discover();
  for (const device of snapshot.devices) {
    device.programs.push({ mRID: 'extra', primacy: 2, controlListHref: '/broken' });
  }
  bodies.set('/e/shared', () => controlXml({
    mRID: 'shared', fixedW: 100, replyTo: '/reply', responseRequired: '03', currentStatus: 2,
  }));
  expect(await poller.poll(snapshot)).toMatchObject({
    unresolvedLFDIs: [a, b], lifecycleUpdates: [{ assignedLFDIs: [a, b], kind: 'cancelled' }],
  });
});

it('remembers program membership across invalid rounds without exposing stale devices', async () => {
  const { round, discover, bodies, store, devices } = setup(() => 10);
  devices.pop();
  await discover();
  const inventory = bodies.get('/devices')!;
  bodies.delete('/devices');
  for (let i = 0; i < 2; i++) {
    await expect(discover()).rejects.toThrow();
    expect(await store.loadAssignmentSnapshot()).toMatchObject({ valid: false, devices: [] });
  }
  bodies.set('/devices', inventory);
  const assignments = bodies.get('/f/a')!;
  bodies.delete('/f/a');
  expect((await round()).intents.map(i => i.assignedLFDIs.sort())).toEqual([[a, b]]);
  expect((await store.loadAssignmentSnapshot())?.devices[0].lastProgramMrids).toEqual(['shared']);
  bodies.set('/f/a', assignments);
  expect((await round()).intents.map(i => i.assignedLFDIs)).toEqual([]);
});

it('isolates a bad device link and reports malformed identities while reading valid devices', async () => {
  const { discover, bodies, poller } = setup();
  bodies.set('/devices', () => list('EndDeviceList', [
    `<EndDevice href="http://127.0.0.1/bad"><lFDI>${a}</lFDI></EndDevice>`,
    '<EndDevice href="/bad"><lFDI>invalid</lFDI></EndDevice>',
    '<EndDevice href="/empty"><lFDI/></EndDevice>',
    `<EndDevice href="/b"><lFDI>${b}</lFDI><FunctionSetAssignmentsListLink href="/f/b"/></EndDevice>`,
  ]));
  const snapshot = await discover();
  expect(snapshot.invalidLFDIs).toEqual(['invalid', '']);
  expect(snapshot.devices).toMatchObject([
    { lFDI: a, unresolved: expect.any(String) }, { lFDI: b }, { lFDI: c, unresolved: expect.any(String) },
  ]);
  expect((await poller.poll(snapshot)).intents.map(i => i.assignedLFDIs)).toEqual([[b]]);
});

it('follows next links through pages without declared totals', async () => {
  const { resources, bodies } = setup();
  for (const id of [1, 2, 3]) {
    const next = id < 3 ? `<Link rel="next" href="/page/${id + 1}"/>` : '';
    bodies.set('/page/' + id, () => `<FunctionSetAssignmentsList xmlns="urn:ieee:std:2030.5:ns" results="1">
      <FunctionSetAssignments><mRID>${id}</mRID></FunctionSetAssignments>${next}</FunctionSetAssignmentsList>`);
  }
  expect((await resources.functionSetAssignments('/page/1')).map(item => item.mRID)).toEqual(['1', '2', '3']);
});

it('evicts every page of a list refused for inconsistent results', async () => {
  const { resources, transport } = setup();
  const conditional: boolean[] = [];
  let broken = true;
  transport.request = async (_, href, options) => {
    const second = href.includes('s=1');
    conditional.push(Boolean(options?.headers));
    const xml = list('FunctionSetAssignmentsList', [
      `<FunctionSetAssignments><mRID>${second ? 'last' : 'first'}</mRID></FunctionSetAssignments>`,
    ], 2);
    return {
      status: options?.headers ? 304 : 200, headers: { etag: 'same' },
      body: second && broken ? xml.replace('results="1"', 'results="2"') : xml,
    };
  };
  await expect(resources.functionSetAssignments('/f')).rejects.toThrow(/results/);
  broken = false;
  expect(await resources.functionSetAssignments('/f')).toHaveLength(2);
  expect(conditional).toEqual([false, false, false, false]);
});

it('keeps healthy fleet registrations when a listed device has an unsafe link', async () => {
  const { resources, store, bodies } = setup();
  bodies.set('/devices', () => list('EndDeviceList', [
    `<EndDevice href="http://127.0.0.1/wrong"><lFDI>${a}</lFDI></EndDevice>`,
    `<EndDevice href="/b"><lFDI>${b}</lFDI></EndDevice>`,
  ]));
  const result = await new EndDeviceEnrollment({ resources, store }).reconcileFleet('/cap', [a, b]);
  expect(result.failures).toMatchObject([{ lFDI: a }]);
  expect(result.devices).toMatchObject([{ lFDI: b }]);
  expect(await store.loadEndDevice(b)).toMatchObject({ href: '/b' });
});

it('keeps missing devices unresolved until the inventory can prove departure', async () => {
  const { accept, discover, bodies, poller, store } = setup();
  await accept();
  bodies.set('/devices', () => list('EndDeviceList', [
    '<EndDevice href="/bad"><lFDI>invalid</lFDI></EndDevice>',
    `<EndDevice href="/b"><lFDI>${b}</lFDI></EndDevice>`,
  ]));
  const snapshot = await discover();
  expect((await poller.poll(snapshot)).lifecycleUpdates).toMatchObject([{ assignedLFDIs: [b] }]);
  expect(snapshot.devices.filter(d => d.unresolved)).toMatchObject([
    { lFDI: a, lastProgramMrids: ['shared'] }, { lFDI: c, lastProgramMrids: ['other'] },
  ]);
  expect((await store.listPendingResponses()).map(e => e.response.endDeviceLFDI)).toEqual([b]);
  bodies.set('/devices', () => list('EndDeviceList', []));
  expect((await poller.poll(await discover())).lifecycleUpdates.map(u => u.assignedLFDIs)).toEqual([[a], [c]]);
});

it.each(['', 'invalid'])('defers missing registrations while repeated identity "%s" is unreadable', async text => {
  const { resources, store, bodies, transport } = setup();
  const valid = `<EndDevice href="/b"><lFDI>${b}</lFDI></EndDevice>`;
  const bad = `<EndDevice href="/bad"><lFDI>${text}</lFDI></EndDevice>`;
  bodies.set('/devices', () => list('EndDeviceList', [bad, valid, bad]));
  const enrollment = new EndDeviceEnrollment({ resources, store });
  const result = await enrollment.reconcileFleet('/cap', [a, b]);
  expect(result.devices).toMatchObject([{ lFDI: b }]);
  expect(result.failures).toMatchObject([{ lFDI: a, status: 0, reason: 'unreadable-identity' }]);
  expect(transport.requests.every(r => r.method === 'GET')).toBe(true);
  bodies.set('/devices', () => list('EndDeviceList', [valid]));
  await enrollment.reconcileFleet('/cap', [a, b]);
  expect(transport.requests.filter(r => r.method === 'POST')).toHaveLength(1);
});

it('does not mistake unreadable identities on distinct pages for duplicate devices', async () => {
  const { discover, bodies } = setup();
  const bad = '<EndDevice href="/bad"><lFDI>invalid</lFDI></EndDevice>';
  let page = 0;
  bodies.set('/devices', () => list('EndDeviceList', [bad,
    `<EndDevice href="/d"><lFDI>${[a, b][page++]}</lFDI></EndDevice>`], 4));
  const snapshot = await discover([a, b]);
  expect(snapshot.invalidLFDIs).toHaveLength(2);
  expect(snapshot.devices.map(d => d.lFDI)).toEqual([a, b]);
});

it('isolates a missing link without hiding a successful registration and inventory refresh', async () => {
  const { resources, store, transport } = setup();
  let created = false;
  transport.request = async (method, href): Promise<CsipResponse> => {
    if (method === 'POST') {
      created = true;
      return { status: 201, headers: { location: '/b' }, body: '' };
    }
    const body = href.includes('/cap')
      ? '<DeviceCapability pollRate="30" xmlns="urn:ieee:std:2030.5:ns"><EndDeviceListLink href="/devices"/></DeviceCapability>'
      : list('EndDeviceList', [`<EndDevice><lFDI>${a}</lFDI></EndDevice>`,
        ...(created ? [`<EndDevice href="/b"><lFDI>${b}</lFDI></EndDevice>`] : [])]);
    return { status: 200, headers: {}, body };
  };
  const result = await new EndDeviceEnrollment({ resources, store }).reconcileFleet('/cap', [a, b]);
  expect(result.failures).toEqual([{ lFDI: a, status: 0, reason: 'invalid-link' }]);
  expect(result.inventoryChanged).toBe(true);
  expect(result.snapshot.endDevices).toHaveLength(2);
  expect(result.devices.map(d => d.lFDI)).toEqual([b]);
});

it('propagates ambiguous identities found during conflict recovery to the rest of the round', async () => {
  const { resources, store, bodies, transport } = setup();
  let refreshed = false;
  bodies.set('/devices', () => list('EndDeviceList', [
    `<EndDevice href="/b"><lFDI>${refreshed ? 'invalid' : b}</lFDI></EndDevice>`,
  ]));
  const request = transport.request.bind(transport);
  transport.request = async (method, href, options) => {
    if (method !== 'POST') return request(method, href, options);
    refreshed = true;
    throw new CsipProtocolError('conflict', 409);
  };
  const result = await new EndDeviceEnrollment({ resources, store }).reconcileFleet('/cap', [a, b]);
  expect(result.snapshot.endDevices.map(d => d.lFDI)).toEqual(['invalid']);
  expect(result.failures?.map(f => f.lFDI)).toEqual([a, b]);
});

it.each(['new', 'pending', 'retry', 'still active'])('keeps observation separate from eligibility for a %s handover', async stage => {
  const { resources, store, bodies, discover, poller } = setup();
  const now = () => 250;
  let loseAdmission = false;
  const session = new CsipSession({
    connectionId: 'test', resources, store, now,
    sink: {
      async dispatch() {
        if (loseAdmission) throw Error('lost');
        return { status: 'accepted' };
      },
      async reconcile() { return { status: 'not-admitted' }; },
      async updateLifecycle() {},
    },
  });
  const [old] = (await session.runOnce(await discover([a, b]))).delivered;
  if (stage !== 'still active') await session.recordOutcome(old.internalEventId, 'completed', a);
  const original = bodies.get('/e/shared')!();
  const added = controlXml({ mRID: 'later', fixedW: 90 }).match(/<DERControl [\s\S]*<\/DERControl>/)![0];
  bodies.set('/e/shared', () => original.replace('all="1" results="1"', 'all="2" results="2"')
    .replace('</DERControlList>', added + '</DERControlList>'));
  if (stage === 'pending') await poller.poll(await discover([a, b]));
  if (stage === 'retry') {
    loseAdmission = true;
    await session.runOnce(await discover([a, b]));
    loseAdmission = false;
  }
  const discovery = new AssignmentDiscovery({ resources, store, now });
  await discovery.reconcile('/cap', new Set([a, b]), new Set([b]));
  const snapshot = (await store.loadAssignmentSnapshot())!;
  expect(snapshot.devices[0].programs[0].mRID).toBe('shared');
  const result = await session.runOnce(snapshot);
  expect(result.delivered.map(i => [i.wireMrid, i.assignedLFDIs])).toEqual([['later', [b]]]);
  expect(result.lifecycleUpdates).toEqual([]);
  if (stage === 'still active') {
    bodies.set('/f/a', () => list('FunctionSetAssignmentsList', []));
    const next = await discovery.reconcile('/cap', new Set([a, b]), new Set([b]));
    expect((await session.runOnce(next)).lifecycleUpdates).toMatchObject([
      { internalEventId: old.internalEventId, assignedLFDIs: [a] },
    ]);
  }
});

it('rereads the inventory after creation without Location before deciding absence', async () => {
  const { resources, store, bodies, devices, transport, accept, poller } = setup();
  await accept();
  devices.shift();
  let reads = 0;
  const request = transport.request.bind(transport);
  transport.request = async (method, href, options) => {
    if (!href.includes('/devices')) return request(method, href, options);
    reads++;
    return { status: options?.headers ? 304 : 200, headers: { etag: 'fixed' }, body: bodies.get('/devices')!() };
  };
  transport.post = async () => {
    devices.unshift(a);
    return { status: 201, headers: {}, body: '' };
  };
  const result = await new EndDeviceEnrollment({ resources, store }).reconcileFleet('/cap', [a, b]);
  const snapshot = await new AssignmentDiscovery({ resources, store, now: () => 250 })
    .reconcile('/cap', new Set(devices), undefined, { snapshot: result.snapshot });
  expect((await poller.poll(snapshot)).lifecycleUpdates).toEqual([]);
  expect(reads).toBe(2);
  expect(result.devices.map(d => d.lFDI)).toEqual([a, b]);
  expect(result.inventoryChanged).toBe(true);
});

it.each(['<DERListLink href=""/>', '<FunctionSetAssignmentsListLink/>',
  '<DERListLink href="/one"/><DERListLink href="/two"/>', '<DERListLink href="   "/>',
  '<FunctionSetAssignmentsListLink href="/bad%xx"/>', '<DERListLink href="bad link"/>'])(
  'isolates a malformed device link on refresh: %s', async link => {
    const { resources, store, bodies, transport } = setup();
    const items = [`<EndDevice href="/b"><lFDI>${b}</lFDI></EndDevice>`];
    bodies.set('/devices', () => list('EndDeviceList', items));
    transport.post = async () => {
      items.push(`<EndDevice href="/a"><lFDI>${a}</lFDI>${link}</EndDevice>`);
      throw new CsipProtocolError('conflict', 409);
    };
    const { snapshot, failures } = await new EndDeviceEnrollment({ resources, store }).reconcileFleet('/cap', [a, b]);
    expect(failures).toEqual([{ lFDI: a, status: 0, reason: 'invalid-link' }]);
    expect(await store.loadEndDevice(b)).toMatchObject({ href: '/b' });
    const assignments = await new AssignmentDiscovery({ resources, store }).reconcile('/cap', new Set([a, b]), undefined, { snapshot });
    expect(assignments.devices).toMatchObject([{ lFDI: b }, { lFDI: a, unresolved: 'invalid-link' }]);
  },
);

it.each([302, 403, 503])('rejects a resolved HTTP %i before parsing or caching the inventory', async status => {
  const { resources, store, transport } = setup();
  const request = transport.request.bind(transport);
  let registrations = 0;
  transport.request = async (method, href, options) => {
    if (method === 'POST') registrations++;
    if (method === 'GET' && href.includes('/devices')) {
      return { status, headers: { etag: 'error' }, body: list('EndDeviceList', []) };
    }
    return request(method, href, options);
  };
  const enrollment = new EndDeviceEnrollment({ resources, store });
  await expect(enrollment.reconcileFleet('/cap', [a])).rejects.toMatchObject({ status });
  expect(registrations).toBe(0);
  expect(await store.loadResource(resources.canonicalHref('/devices?l=500'))).toBeUndefined();
});

it.each(['inventory', 'creation', 'refusal', 'refresh'])('keeps batch enrollment local to the device on %s failure', async fault => {
  const { resources, store, bodies, transport } = setup();
  const broken = `<EndDevice href="/a"><lFDI>${a}</lFDI><DERListLink href="/bad%xy"/></EndDevice>`;
  const good = `<EndDevice href="/b"><lFDI>${b}</lFDI></EndDevice>`;
  const items = fault === 'inventory' ? [broken] : [];
  bodies.set('/devices', () => list('EndDeviceList', items));
  transport.post = async (_, body) => {
    if (body.includes(a)) {
      if (fault === 'refusal') throw new CsipProtocolError('refused', 403);
      if (fault === 'refresh') {
        items.push(broken);
        throw new CsipProtocolError('conflict', 409);
      }
      return { status: 201, headers: { location: 'https://other.example/a' }, body: '' };
    }
    items.push(good);
    return { status: 201, headers: { location: '/b' }, body: '' };
  };
  const enrollment = new EndDeviceEnrollment({ resources, store, concurrency: 1 });
  const devices = await enrollment.reconcileMany('/cap', [a, b]);
  expect(devices.map(d => d.lFDI)).toEqual([b]);
  expect(devices.failures).toEqual([fault === 'refusal'
    ? { lFDI: a, status: 403 } : { lFDI: a, status: 0, reason: 'invalid-link' }]);
  expect(await store.loadEndDevice(b)).toEqual(devices[0]);
  expect(await store.loadEndDevice(a)).toBeUndefined();
});

it('isolates an invalid control list in a supplied assignment snapshot', async () => {
  const { poller, discover } = setup();
  const snapshot = await discover([a, b]);
  snapshot.devices[0].programs[0].controlListHref = 'https://other.example/events';
  const result = await poller.poll(snapshot);
  expect(result.unresolvedLFDIs).toEqual([a]);
  expect(result.intents.map(i => i.assignedLFDIs)).toEqual([[b]]);
});
