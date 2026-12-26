import { expect, it, vi } from 'vitest';
import {
  AssignmentDiscovery, ControlPoller, CsipDiscoveryError, CsipProtocolError, CsipSession, EndDeviceEnrollment,
  MemorySessionStore, ResourceClient, TelemetryPublisher, createCsipTransport, controlResponseEffects, queueControlResponse,
  type AssignmentSnapshot, type ControlIntent, type ControlSink, type SessionStore, type StoredControl, type StoredResponseEffect,
} from '../src/index.js';
import { SerializableSessionStore } from '../../cli/src/conformance/session-store.js';
import { controlXml, MemoryTransport } from './control-helpers.js';
import legacy from './control-0.7.1.json';
import rejection from './rejection-0.7.1.json';

const [a, b] = ['a', 'b'].map(c => c.repeat(40));
const program = { mRID: 'program', primacy: 5, controlListHref: '/events' };
const fleet = (...ids: string[]): AssignmentSnapshot => ({
  valid: true, devices: ids.map(lFDI => ({ lFDI, programs: [program] })),
});
const accepted = async () => ({ status: 'accepted' as const });
const denied = async () => ({ status: 'not-admitted' as const });
function fixture(store: SessionStore = new MemorySessionStore(), responseRequired = '02') {
  const transport = new MemoryTransport();
  const resources = new ResourceClient({ transport, store });
  let time = 250;
  const serve = (currentStatus = 0) => transport.getBodies.set('/events', () =>
    controlXml({ mRID: 'shared', fixedW: 100, currentStatus, replyTo: '/reply', responseRequired }));
  serve();
  const sink: ControlSink = { dispatch: vi.fn(accepted), reconcile: vi.fn(accepted), updateLifecycle: vi.fn(async () => {}) };
  const options = { connectionId: 'test', resources, store, sink, now: () => time };
  const session = () => new CsipSession(options);
  const poller = new ControlPoller(options);
  const posts = vi.spyOn(resources, 'postControlResponse');
  const statuses = (id = a) => posts.mock.calls.flatMap(([, r]) => r.endDeviceLFDI === id ? [r.status] : []);
  return { session, store, sink, poller, serve, transport, resources, posts, statuses, clock: (t: number) => { time = t; } };
}

it('settles a withdrawal observed while dispatch is outstanding', async () => {
  const { session, sink, poller, serve, statuses } = fixture();
  sink.dispatch = async () => {
    serve(2);
    await poller.poll(fleet(a));
    return accepted();
  };
  await session().runOnce(fleet(a));
  expect(sink.updateLifecycle).toHaveBeenCalledOnce();
  expect(statuses()).toEqual([6]);
});

it('keeps a concurrent silent completion while removing a different device', async () => {
  const store = new MemorySessionStore();
  const { session, poller, sink } = fixture(store, '00');
  const { delivered: [intent] } = await session().runOnce(fleet(a, b));
  const load = store.loadResponseEffects.bind(store);
  let report: Promise<number> | undefined;
  const finish = () => report ??= session().recordOutcome(intent.internalEventId, 'completed', b);
  vi.spyOn(store, 'loadResponseEffects').mockImplementationOnce(async ids => {
    finish();
    await new Promise(resolve => setImmediate(resolve));
    return load(ids);
  });
  const commit = store.completeControlAdmission.bind(store);
  vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (...args) => {
    finish();
    await new Promise(resolve => setImmediate(resolve));
    await commit(...args);
  });
  const poll = poller.poll(fleet(b));
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all([poll, finish()]);
  await session().runOnce(fleet());
  expect(sink.updateLifecycle).toHaveBeenCalledTimes(1);
  expect(sink.updateLifecycle).toHaveBeenCalledWith(expect.objectContaining({ assignedLFDIs: [a] }));
});

it('allows a final POST to await a report for another device', async () => {
  const { session, posts, statuses } = fixture();
  const { delivered: [intent] } = await session().runOnce(fleet(a, b));
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  posts.mockImplementationOnce(async () => {
    await session().recordOutcome(intent.internalEventId, 'completed', b);
    return { status: 201, headers: {}, body: '' };
  });
  await session().flushResponses();
  await session().flushResponses();
  expect(statuses(b)).toEqual([3]);
}, 1500);

it('isolates response read errors by recipient', async () => {
  const store = new MemorySessionStore();
  const { session, statuses } = fixture(store);
  const { delivered: [intent] } = await session().runOnce(fleet(a, b));
  await session().recordOutcome(intent.internalEventId, 'completed');
  const load = store.loadResponseEffects.bind(store);
  vi.spyOn(store, 'loadResponseEffects').mockImplementation(async ids => {
    if (ids.some(id => id.includes('\0' + a + '\0'))) throw Error('read');
    return load(ids);
  });
  expect(await session().flushResponses()).toEqual({ sent: 1, failed: 1 });
  expect(statuses(b)).toEqual([3]);
});

it('bounds control reads and recipient copies across 200 orders of 200 devices', async () => {
  const store = new MemorySessionStore();
  const { session, posts } = fixture(store);
  posts.mockImplementation(async () => ({ status: 201, body: '', headers: {} }));
  const assignedLFDIs = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(40, '0'));
  for (let i = 0; i < 200; i++) {
    const intent = { ...legacy.intent, assignedLFDIs, internalEventId: String(i) } as ControlIntent;
    await store.saveControl({ ...legacy, intent, internalEventId: intent.internalEventId, admissionState: 'accepted',
      finalStatusByLFDI: {} });
    await queueControlResponse(store, intent, 3, 250);
  }
  let reads = 0, copies = 0, scans = 0, scannedRecipients = 0;
  const list = store.listControls.bind(store);
  vi.spyOn(store, 'listControls').mockImplementation(async () => {
    scans++;
    const orders = await list();
    for (const order of orders) scannedRecipients += order.intent.assignedLFDIs.length;
    return orders;
  });
  const load = store.loadControl.bind(store);
  vi.spyOn(store, 'loadControl').mockImplementation(async id => {
    reads++;
    const order = await load(id);
    copies += order!.intent.assignedLFDIs.length;
    return order;
  });
  const start = performance.now();
  expect(await session().flushResponses()).toEqual({ sent: 40_000, failed: 0 });
  console.info({ reads, copies, scans, scannedRecipients, elapsedMs: performance.now() - start });
  expect(scans).toBeLessThanOrEqual(1);
  expect(scannedRecipients).toBeLessThanOrEqual(40_000);
  expect(reads).toBeLessThanOrEqual(200);
  expect(copies + scannedRecipients).toBeLessThanOrEqual(40_000);
}, 60_000);

it('uses the refreshed inventory even when a conflict reveals a broken link', async () => {
  const { resources, store, session, transport, statuses } = fixture();
  await session().runOnce(fleet(a));
  transport.getBodies.set('/cap', () => '<DeviceCapability xmlns="urn:ieee:std:2030.5:ns" pollRate="30"><EndDeviceListLink href="/list"/></DeviceCapability>');
  let items = '';
  transport.getBodies.set('/list', () => '<EndDeviceList xmlns="urn:ieee:std:2030.5:ns">' + items + '</EndDeviceList>');
  transport.post = async () => {
    items = '<EndDevice href="https://other.example/d"><lFDI>' + a + '</lFDI></EndDevice>';
    throw new CsipProtocolError('conflict', 409);
  };
  const { snapshot } = await new EndDeviceEnrollment({ store, resources }).reconcileFleet('/cap', [a]);
  const assignments = await new AssignmentDiscovery({ store, resources }).reconcile('/cap', new Set([a]), undefined, { snapshot });
  await session().runOnce(assignments);
  expect(statuses()).toEqual([]);
  expect(assignments.devices[0].unresolved).toBeTruthy();
});

it.each([2, 3, 4])('retains first status %i even with no readable recipients', async status => {
  const { poller, session, serve, store, statuses, sink } = fixture();
  serve(status);
  const snapshot = fleet(a);
  snapshot.devices[0].programs.push({ ...program, controlListHref: '/broken' });
  await poller.poll(snapshot);
  serve();
  await session().runOnce(fleet(a));
  expect(await store.listControls()).toMatchObject([{ lastStatus: status, admissionState: 'withdrawn' }]);
  expect(sink.dispatch).not.toHaveBeenCalled();
  expect(statuses()).toEqual([]);
});

it('reopens a discarded accepted 0.7.1 rejection only once', async () => {
  const { store, session, statuses } = fixture();
  await store.saveControl(legacy as StoredControl);
  await store.saveResponseEffect(rejection as StoredResponseEffect);
  for (let i = 0; i < 2; i++) {
    await session().recordOutcome(legacy.internalEventId, 'rejected', a);
    await session().flushResponses();
  }
  expect(statuses()).toEqual([252]);
});

it('retries only storage after a successful post', async () => {
  const { session, poller, store, statuses } = fixture();
  const { delivered: [intent] } = await session().runOnce(fleet(a));
  await poller.poll(fleet());
  const save = store.saveResponseEffect.bind(store);
  vi.spyOn(store, 'saveResponseEffect').mockImplementationOnce(async function write(effect) {
    if (effect.sent) throw Error('ack');
    await save(effect);
    vi.spyOn(store, 'saveResponseEffect').mockRejectedValueOnce(Error('ack'));
  });
  expect((await session().flushResponses()).failed).toBe(1);
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  await session().flushResponses();
  expect(statuses()).toEqual([6]);
  expect(await store.listPendingResponses()).toEqual([]);
});

it('only reconciles an expired fixed power dispatch', async () => {
  const { session, sink, clock } = fixture();
  vi.mocked(sink.dispatch).mockRejectedValueOnce(Error('lost'));
  sink.reconcile = vi.fn(denied);
  await session().runOnce(fleet(a));
  clock(505);
  await session().runOnce(fleet());
  expect(sink.reconcile).toHaveBeenCalledOnce();
  expect(sink.dispatch).toHaveBeenCalledOnce();
});

it('dispatches immediately despite a failed read across recreated sessions', async () => {
  const { session, clock, sink } = fixture();
  const snapshot = fleet(b);
  snapshot.devices.push({ lFDI: a, programs: [], unresolved: 'read', lastProgramMrids: ['program'] });
  for (const t of [20, 40, 60]) {
    clock(t);
    await session().runOnce(snapshot);
    expect(sink.dispatch).toHaveBeenCalledOnce();
  }
});

it.each(['new', 'pending'])('expires a %s order at its exact latest end', async stage => {
  const { clock, poller, session, sink, statuses } = fixture();
  if (stage === 'pending') await poller.poll(fleet(a));
  clock(500);
  expect((await poller.poll(fleet(a))).intents).toEqual([]);
  await session().runOnce(fleet(a));
  expect(sink.dispatch).not.toHaveBeenCalled();
  expect(statuses()).toEqual([]);
});

it('holds a single dispatch and then a single lookup across sessions', async () => {
  const { session, sink, store } = fixture();
  sink.dispatch = vi.fn(async intent => {
    expect(await store.loadControl(intent.internalEventId)).toMatchObject({ admissionState: 'uncertain', intent });
    await session().runOnce(fleet(a));
    throw Error('lost');
  });
  sink.reconcile = vi.fn(async () => {
    await session().runOnce(fleet(a));
    return accepted();
  });
  await session().runOnce(fleet(a));
  expect(sink.reconcile).not.toHaveBeenCalled();
  await session().runOnce(fleet(a));
  expect(sink.dispatch).toHaveBeenCalledOnce();
  expect(sink.reconcile).toHaveBeenCalledOnce();
});

it('serializes poll rounds across pollers on the same connection', async () => {
  const { resources, session, poller } = fixture();
  const read = resources.derControls.bind(resources);
  let active = 0, peak = 0;
  vi.spyOn(resources, 'derControls').mockImplementation(async href => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return read(href);
  });
  await Promise.all([poller.poll(fleet(a)), session().runOnce(fleet(a))]);
  expect(peak).toBe(1);
});

it.each(['accepted', 'not-admitted'] as const)('keeps earlier departures through supersession and %s', async status => {
  const { sink, session, poller, serve, statuses } = fixture();
  vi.mocked(sink.dispatch).mockRejectedValueOnce(Error('lost'));
  await session().runOnce(fleet(a, b));
  await poller.poll(fleet(b));
  serve(4);
  sink.reconcile = async () => ({ status });
  await session().runOnce(fleet(b));
  expect(statuses(a)).toEqual([6]);
  expect(statuses(b)).toEqual([7]);
  expect(sink.updateLifecycle).toHaveBeenCalledTimes(status === 'accepted' ? 2 : 0);
  expect(sink.dispatch).toHaveBeenCalledOnce();
});

it('discards provisional execution on permanent denial', async () => {
  const { session, sink, statuses, store } = fixture(undefined, '03');
  sink.dispatch = async intent => {
    await session().recordOutcome(intent.internalEventId, 'started');
    await queueControlResponse(store, intent, 3, 250);
    await session().flushResponses();
    return { status: 'terminal-rejected' };
  };
  await session().runOnce(fleet(a));
  expect(statuses()).toEqual([252]);
  expect(await session().recordOutcome(legacy.internalEventId, 'started')).toBe(0);
});

it('holds contradictory non-admission and retries only unaffected recipients', async () => {
  const { session, sink, statuses } = fixture();
  vi.mocked(sink.dispatch).mockImplementationOnce(async intent => {
    await session().recordOutcome(intent.internalEventId, 'completed', a);
    throw Error('lost');
  });
  sink.reconcile = denied;
  await session().runOnce(fleet(a, b));
  const result = await session().runOnce(fleet(a, b));
  expect(result.responses.held).toEqual([{ internalEventId: legacy.internalEventId, lFDI: a }]);
  expect(result.delivered.map(i => i.assignedLFDIs)).toEqual([[b]]);
  expect(statuses()).toEqual([]);
});

it('does not accept execution reports for pending or withdrawn recipients', async () => {
  const { poller, session, store, statuses } = fixture();
  const [intent] = (await poller.poll(fleet(a))).intents;
  expect(await queueControlResponse(store, intent, 3, 250)).toBe(0);
  await poller.poll(fleet());
  expect(await session().recordOutcome(intent.internalEventId, 'started')).toBe(0);
  await session().flushResponses();
  expect(statuses()).toEqual([6]);
});

it('retries a failed lifecycle callback as one group', async () => {
  const { session, sink, store } = fixture();
  await session().runOnce(fleet(a, b));
  vi.mocked(sink.updateLifecycle).mockRejectedValueOnce(Error('offline'));
  expect((await session().runOnce(fleet())).failedLifecycleUpdates).toBe(1);
  expect(await store.listPendingLifecycleEffects()).toHaveLength(1);
  await session().runOnce(fleet());
  expect(vi.mocked(sink.updateLifecycle).mock.calls.map(([u]) => u.assignedLFDIs)).toEqual([[a, b], [a, b]]);
  expect((await store.listControls())[0].completedLFDIs).toBeUndefined();
});

it('sends receipt, start and final once each across concurrent flushes', async () => {
  const { session, sink, statuses } = fixture(undefined, '03');
  sink.dispatch = async intent => {
    await session().recordOutcome(intent.internalEventId, 'started');
    await session().recordOutcome(intent.internalEventId, 'completed');
    return accepted();
  };
  await session().runOnce(fleet(a));
  expect(statuses()).toEqual([1, 2, 3]);
  const { session: next, posts, statuses: sent } = fixture();
  const [intent] = (await next().runOnce(fleet(a))).delivered;
  await next().recordOutcome(intent.internalEventId, 'started');
  posts.mockImplementationOnce(async () => {
    await next().flushResponses();
    return { status: 201, headers: {}, body: '' };
  });
  await next().flushResponses();
  expect(sent()).toEqual([2]);
});

it.each([false, true])('reloads an uncertain attempt write (committed %s) before replacing', async committed => {
  const { store, session, poller, statuses } = fixture();
  const [intent] = (await session().runOnce(fleet(a))).delivered;
  await poller.poll(fleet());
  const save = store.saveResponseEffect.bind(store);
  vi.spyOn(store, 'saveResponseEffect').mockImplementationOnce(async effect => {
    if (committed) await save(effect);
    throw Error('uncertain');
  });
  expect((await session().flushResponses()).failed).toBe(1);
  expect(statuses()).toEqual([]);
  await queueControlResponse(store, intent, 3, 251, a);
  await session().flushResponses();
  expect(statuses()).toEqual([committed ? 6 : 3]);
  expect((await store.listControls())[0].completedLFDIs).toEqual([a]);
});

it('bounds an unresponsive custom transport while another device progresses', async () => {
  const { session, transport, statuses } = fixture();
  const [intent] = (await session().runOnce(fleet(a, b))).delivered;
  await session().recordOutcome(intent.internalEventId, 'completed');
  Object.assign(transport, { timeoutMs: 40 });
  let timedOut = false;
  transport.post = async (_, body, signal?: AbortSignal) => {
    if (body.includes(a)) return new Promise(() => signal?.addEventListener('abort', () => { timedOut = true; }));
    expect(timedOut).toBe(false);
    return { status: 201, headers: {}, body: '' };
  };
  expect(await session().flushResponses()).toEqual({ sent: 1, failed: 1 });
  expect(statuses(b)).toEqual([3]);
  expect(timedOut).toBe(true);
});

it('reports ambiguous legacy finals without selecting one, even if both were marked sent', async () => {
  const { session, store, statuses } = fixture();
  await store.saveControl(legacy as StoredControl);
  for (const status of [6, 3] as const) {
    const [effect] = controlResponseEffects(legacy.intent as ControlIntent, status, 100);
    delete effect.origin;
    await store.saveResponseEffect({ ...effect, sent: true });
  }
  expect((await session().flushResponses()).held).toEqual([{ internalEventId: legacy.internalEventId, lFDI: a }]);
  await session().recordOutcome(legacy.internalEventId, 'failed');
  await session().flushResponses();
  expect(statuses()).toEqual([]);
});

it.each(['memory', 'serialized'])('recovers every durable prefix with %s storage', async kind => {
  async function scenario(cut: number) {
    let durable = kind === 'memory' ? new MemorySessionStore() : new SerializableSessionStore();
    let admitted = 0, updates = 0, count = 0, stopped = false;
    const wire = new Map<string, number[]>([[a, []], [b, []]]);
    function checkpoint() {
      if (++count === cut) {
        stopped = true;
        throw Error('stop');
      }
    }
    async function run() {
      const store = new Proxy(durable, {
        get(target, key) {
          const method = Reflect.get(target, key);
          if (typeof method !== 'function') return method;
          return async (...args: unknown[]) => {
            if (stopped) throw Error('stopped');
            const value = await method.apply(target, args);
            if (/^(save|complete)/.test(String(key))) checkpoint();
            return value;
          };
        },
      });
      const { session, sink, posts } = fixture(store, '03');
      sink.dispatch = async () => {
        if (stopped) throw Error('stopped');
        admitted++;
        checkpoint();
        return accepted();
      };
      sink.reconcile = async () => admitted ? accepted() : denied();
      sink.updateLifecycle = async () => {
        if (stopped) throw Error('stopped');
        updates++;
        checkpoint();
      };
      posts.mockImplementation(async (_, response) => {
        if (stopped) throw Error('stopped');
        wire.get(response.endDeviceLFDI)!.push(response.status);
        checkpoint();
        return { status: 201, body: '', headers: {} };
      });
      await session().runOnce(fleet(a, b));
      await session().recordOutcome(legacy.internalEventId, 'started', a);
      await session().recordOutcome(legacy.internalEventId, 'completed', a);
      await session().runOnce(fleet(a));
      await session().runOnce(fleet(a));
    }
    try { await run(); } catch (error) { if (!stopped) throw error; }
    if (cut) {
      expect(stopped).toBe(true);
      if (durable instanceof SerializableSessionStore) {
        durable = SerializableSessionStore.from(JSON.parse(JSON.stringify(durable.serialize())));
      }
      stopped = false;
      await run();
    }
    expect(admitted).toBe(1);
    expect(updates).toBeGreaterThanOrEqual(1);
    expect([...new Set(wire.get(a))]).toEqual([1, 2, 3]);
    expect([...new Set(wire.get(b))]).toEqual([1, 6]);
    for (const values of wire.values()) expect(values).toEqual([...values].sort());
    expect(await durable.listPendingResponses()).toEqual([]);
    expect(await durable.listPendingLifecycleEffects()).toEqual([]);
    return count;
  }
  const steps = await scenario(0);
  console.info({ kind, steps });
  for (let cut = 1; cut <= steps; cut++) await scenario(cut);
});

it('recovers a lost legacy rejection on flush alone and retains a delivered rejection', async () => {
  for (const admissionState of ['accepted', 'terminal-rejected'] as const) {
    const store = new SerializableSessionStore();
    await store.saveControl({ ...legacy, admissionState } as StoredControl);
    const [effect] = controlResponseEffects(legacy.intent as ControlIntent, 252, 250);
    await store.saveResponseEffect({ ...effect, sent: true });
    const first = fixture(store);
    await first.session().flushResponses();
    expect(first.statuses()).toEqual(admissionState === 'accepted' ? [252] : []);
    const restarted = fixture(SerializableSessionStore.from(store.serialize()));
    await restarted.session().flushResponses();
    expect(restarted.statuses()).toEqual([]);
  }
});

it('holds a single legacy unsent final through a different host outcome', async () => {
  const { session, store, statuses } = fixture();
  await store.saveControl(legacy as StoredControl);
  const [effect] = controlResponseEffects(legacy.intent as ControlIntent, 6, 200);
  delete effect.origin;
  await store.saveResponseEffect(effect);
  await session().recordOutcome(legacy.internalEventId, 'completed');
  await session().flushResponses();
  expect(statuses()).toEqual([6]);
});

it('limits concurrent responses across flushes and leaves unscheduled choices replaceable', async () => {
  const ids = Array.from({ length: 24 }, (_, i) => i.toString(16).padStart(40, '0'));
  const { session, poller, posts, statuses } = fixture();
  const [intent] = (await session().runOnce(fleet(...ids))).delivered;
  await poller.poll(fleet());
  let active = 0, peak = 0;
  posts.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    if (peak === 1) await session().recordOutcome(intent.internalEventId, 'completed', ids.at(-1));
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { status: 201, body: '', headers: {} };
  });
  await Promise.all([session().flushResponses(), session().flushResponses()]);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(statuses(ids.at(-1))).toEqual([3]);
  expect(posts).toHaveBeenCalledTimes(24);
});

it('includes name resolution in the response deadline', async () => {
  const transport = createCsipTransport({
    environment: 'local-test', baseUrl: 'http://fixture.invalid', timeoutMs: 25, resolveDns: () => new Promise(() => {}),
  });
  try {
    const resources = new ResourceClient({ transport, store: new MemorySessionStore() });
    await expect(resources.postControlResponse('/reply', {
      createdDateTime: 250, endDeviceLFDI: a, status: 3, subject: 'shared',
    })).rejects.toMatchObject({ kind: 'timeout' });
  } finally { transport.close(); }
});

it('rechecks unchanged targets, prior failures and absences on a conflict refresh', async () => {
  const { transport, store, resources } = fixture();
  const c = 'c'.repeat(40);
  const d = 'd'.repeat(40);
  const device = (id: string, href: string) => `<EndDevice href="${href}"><lFDI>${id}</lFDI></EndDevice>`;
  let items = device(a, '/old') + device(b, 'https://other.example/') + device(c, '/gone');
  transport.getBodies.set('/cap', () => '<DeviceCapability xmlns="urn:ieee:std:2030.5:ns" pollRate="30"><EndDeviceListLink href="/list"/></DeviceCapability>');
  transport.getBodies.set('/list', () => '<EndDeviceList xmlns="urn:ieee:std:2030.5:ns">' + items + '</EndDeviceList>');
  transport.post = async () => {
    items = device(a, '/new') + device(b, '/recovered');
    throw new CsipProtocolError('conflict', 409);
  };
  const result = await new EndDeviceEnrollment({ store, resources }).reconcileFleet('/cap', [a, b, c, d]);
  expect(result.devices.map(x => x.href)).toEqual(['/new', '/recovered']);
  expect(result.failures?.map(x => x.lFDI)).toEqual([c, d]);
  expect(result.snapshot.endDevices.map(x => x.lFDI)).toEqual([a, b]);
});

it('skips absent and broken telemetry targets before registering any readings', async () => {
  const { resources, transport } = fixture();
  transport.getBodies.set('/cap', () => '<DeviceCapability xmlns="urn:ieee:std:2030.5:ns" pollRate="30"><EndDeviceListLink href="/list"/><MirrorUsagePointListLink href="/points"/></DeviceCapability>');
  transport.getBodies.set('/list', () => `<EndDeviceList xmlns="urn:ieee:std:2030.5:ns"><EndDevice href="https://other.example/"><lFDI>${a}</lFDI></EndDevice></EndDeviceList>`);
  transport.getBodies.set('/points', () => '<MirrorUsagePointList xmlns="urn:ieee:std:2030.5:ns" all="0" results="0"/>');
  const publisher = new TelemetryPublisher({ resources, source: { async read() { return { timestamp: 1 }; } } });
  expect(await publisher.discover('/cap', new Set([a, b]), { registerReadingTypes: true })).toEqual([]);
  expect(transport.requests.every(r => r.method === 'GET')).toBe(true);
});

it('uses the newest inventory when a lookup races a change in caller scope', async () => {
  const { session, sink, poller } = fixture();
  vi.mocked(sink.dispatch).mockRejectedValueOnce(Error('lost'));
  await session().runOnce(fleet(a, b));
  sink.reconcile = async () => {
    await poller.poll({ ...fleet(b), goneLFDIs: [] });
    return denied();
  };
  expect((await session().runOnce(fleet(a, b))).delivered.map(i => i.assignedLFDIs)).toEqual([[b]]);
});

it('keeps a failed POST fixed when a different final arrives', async () => {
  const { session, poller, transport, statuses } = fixture();
  const [intent] = (await session().runOnce(fleet(a))).delivered;
  await poller.poll(fleet());
  transport.failNextPost = true;
  expect((await session().flushResponses()).failed).toBe(1);
  expect(await session().recordOutcome(intent.internalEventId, 'completed', a)).toBe(0);
  await session().flushResponses();
  expect(statuses()).toEqual([6, 6]);
});

it('cannot overwrite a withdrawal during the admission commit', async () => {
  const { store, session, poller, serve, sink, statuses } = fixture();
  const write = store.completeControlAdmission.bind(store);
  let cancellation: Promise<unknown> | undefined;
  vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (...args) => {
    serve(2);
    cancellation = poller.poll(fleet(a));
    await new Promise(resolve => setImmediate(resolve));
    await write(...args);
  });
  await session().runOnce(fleet(a));
  await cancellation;
  serve();
  await session().runOnce(fleet(a));
  expect(sink.updateLifecycle).toHaveBeenCalledOnce();
  expect(statuses()).toEqual([6]);
});

it('does not let a later admission authorize reports for a pending departure', async () => {
  const { session, poller, sink, statuses } = fixture();
  await poller.poll(fleet(a, b));
  sink.dispatch = async intent => {
    await session().recordOutcome(intent.internalEventId, 'completed', a);
    return accepted();
  };
  expect((await session().runOnce(fleet(b))).delivered).toHaveLength(1);
  expect(statuses()).toEqual([6]);
});

it('preserves the group of a stored lifecycle effect', async () => {
  const { store, session, sink } = fixture();
  const order = { ...legacy, lastStatus: 2, intent: { ...legacy.intent, assignedLFDIs: [a, b] } } as StoredControl;
  await store.saveControl(order);
  const { internalEventId, connectionId, wireMrid, assignedLFDIs } = order.intent;
  await store.saveLifecycleEffect({
    id: internalEventId + '\0assignment-removed', sent: false,
    update: { internalEventId, connectionId, wireMrid, assignedLFDIs, kind: 'cancelled' },
  });
  vi.mocked(sink.updateLifecycle).mockRejectedValueOnce(Error('offline'));
  await session().runOnce(fleet());
  await session().runOnce(fleet());
  expect(vi.mocked(sink.updateLifecycle).mock.calls.map(([u]) => u.assignedLFDIs)).toEqual([[a, b], [a, b]]);
});

it.each([false, true])('clears a pending departure across non-admission and restart (completed %s)', async completed => {
  let store = new SerializableSessionStore();
  const first = fixture(store);
  vi.mocked(first.sink.dispatch).mockRejectedValueOnce(Error('lost'));
  vi.mocked(first.sink.reconcile).mockRejectedValueOnce(Error('offline'));
  await first.session().runOnce(fleet(a, b));
  await first.session().runOnce(fleet(b));
  expect(store.serialize().controls[0].pendingRemovalLFDIs).toEqual([a]);
  if (completed) {
    await first.session().recordOutcome(legacy.internalEventId, 'completed', a);
    expect.soft(store.serialize().controls[0].pendingRemovalLFDIs).toBeUndefined();
  }
  store = SerializableSessionStore.from(JSON.parse(JSON.stringify(store.serialize())));
  const retry = fixture(store);
  retry.sink.reconcile = denied;
  const partial = { ...fleet(b), goneLFDIs: [] };
  const result = await retry.session().runOnce(partial);
  expect(result.delivered.map(i => i.assignedLFDIs)).toEqual([[b]]);
  expect.soft(store.serialize().controls[0].pendingRemovalLFDIs).toBeUndefined();
  const next = fixture(SerializableSessionStore.from(store.serialize()));
  await next.session().runOnce(partial);
  expect(next.statuses(b)).toEqual([]);
  expect(next.sink.updateLifecycle).not.toHaveBeenCalled();
});

it('ignores a stale departure with the same cardinality as the current recipients', async () => {
  const { session, store, sink, statuses } = fixture();
  await session().runOnce(fleet(b));
  const [order] = await store.listControls();
  await store.saveControl({ ...order, pendingRemovalLFDIs: [a] });
  await session().runOnce(fleet(b));
  expect(statuses(b)).toEqual([]);
  expect(sink.updateLifecycle).not.toHaveBeenCalled();
  expect((await store.listControls())[0].pendingRemovalLFDIs).toBeUndefined();
});

it.each([
  ['accepted', 3], ['not-admitted', 3], ['accepted', 6], ['not-admitted', 7],
] as const)('retains a 0.7.1 completion through uncertain admission and %s (status %i)', async (status, final) => {
  const { store, session, sink, statuses } = fixture();
  const intent = { ...legacy.intent, assignedLFDIs: [a, b] } as ControlIntent;
  await store.saveControl({ ...legacy, intent, admissionState: 'uncertain' });
  const [effect] = controlResponseEffects(intent, final, 245, a);
  delete effect.origin;
  await store.saveResponseEffect(effect);
  sink.reconcile = async () => ({ status });
  const result = await session().runOnce(fleet(a, b));
  expect(vi.mocked(sink.dispatch).mock.calls.map(([i]) => i.assignedLFDIs)).toEqual(status === 'accepted' ? [] : [[b]]);
  await session().runOnce(fleet(b));
  expect(sink.updateLifecycle).not.toHaveBeenCalled();
  expect(statuses()).toEqual(status === 'accepted' ? [final] : []);
  expect(result.responses.held?.map(pair => pair.lFDI)).toEqual(status === 'accepted' ? undefined : [a]);
});

it('keeps owed 0.7.1 progress ahead of a queued final', async () => {
  const { store, session, statuses } = fixture();
  const intent = { ...legacy.intent, responseRequired: '03' } as ControlIntent;
  await store.saveControl({ ...legacy, intent, admissionState: 'accepted' });
  for (const status of [1, 2, 3] as const) {
    await store.saveResponseEffect(controlResponseEffects(intent, status, 240 + status)[0]);
  }
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  expect.soft((await store.listPendingResponses())[2].attempted).toBeUndefined();
  await session().flushResponses();
  await session().flushResponses();
  expect(statuses()).toEqual([1, 2, 3]);
});

it.each(['00', '02'])('reports a durable hold after a lost acknowledgement until settlement with flags %s', async flags => {
  const { store, session, sink } = fixture(undefined, flags);
  sink.dispatch = async intent => {
    await session().recordOutcome(intent.internalEventId, 'completed', a);
    throw Error('lost');
  };
  await session().runOnce(fleet(a));
  sink.reconcile = denied;
  const commit = store.completeControlAdmission.bind(store);
  vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw Error('ack');
  });
  expect((await session().runOnce(fleet(a))).failedDeliveries).toBe(1);
  const [order] = await store.listControls();
  expect(order.finalStatusByLFDI?.[a]).toBeNull();
  for (let i = 0; i < 3; i++) {
    expect((await session().flushResponses()).held).toEqual([{ internalEventId: order.internalEventId, lFDI: a }]);
  }
  await store.saveControl({ ...order, finalStatusByLFDI: { [a]: 3 } });
  expect(await session().flushResponses()).toEqual({ sent: flags === '02' ? 1 : 0, failed: 0 });
});

it.each(['memory', 'serialized'])('replaces the matching unattempted poll payload in %s storage', async kind => {
  const { session, store, poller, posts } = fixture(kind === 'memory' ? new MemorySessionStore() : new SerializableSessionStore());
  const [intent] = (await session().runOnce(fleet(a))).delivered;
  await poller.poll(fleet());
  expect(await queueControlResponse(store, intent, 6, 260, a)).toBe(1);
  expect(await queueControlResponse(store, intent, 6, 270, a)).toBe(0);
  await session().flushResponses();
  expect(posts.mock.calls.map(([, r]) => r.createdDateTime)).toEqual([260]);
  expect(await store.loadResponseEffect(controlResponseEffects(intent, 6, 260)[0].id)).toMatchObject({
    origin: 'host', attempted: true, sent: true,
  });
});

it('keeps the origin of a host completion that replaces a different poll status', async () => {
  const { session, store, poller } = fixture();
  const [intent] = (await session().runOnce(fleet(a))).delivered;
  await poller.poll(fleet());
  await queueControlResponse(store, intent, 3, 260, a);
  await session().flushResponses();
  expect(await store.loadResponseEffect(controlResponseEffects(intent, 3, 260)[0].id)).toMatchObject({
    origin: 'host', sent: true, response: { createdDateTime: 260 },
  });
});

it('releases a half-open DNS probe at the response deadline', async () => {
  vi.useFakeTimers();
  const resolveDns = vi.fn(async (): Promise<string[]> => { throw Error('offline'); });
  const transport = createCsipTransport({
    environment: 'local-test', baseUrl: 'http://fixture.invalid', resolveDns, timeoutMs: 10,
    circuitBreaker: { failureThreshold: 1, resetTimeoutMs: 20 },
  });
  try {
    const resources = new ResourceClient({ transport, store: new MemorySessionStore() });
    await expect(resources.deviceCapability('/cap')).rejects.toMatchObject({ kind: 'server' });
    await vi.advanceTimersByTimeAsync(20);
    resolveDns.mockImplementationOnce(() => new Promise(() => {}));
    const probe = resources.postControlResponse('/reply', {
      createdDateTime: 250, endDeviceLFDI: a, status: 3, subject: 'shared',
    }).catch(error => error);
    await vi.advanceTimersByTimeAsync(10);
    expect(await probe).toMatchObject({ kind: 'timeout' });
    await expect(resources.deviceCapability('/cap')).rejects.toMatchObject({ name: 'CsipCircuitOpenError' });
    await vi.advanceTimersByTimeAsync(20);
    await expect(resources.deviceCapability('/cap')).rejects.toMatchObject({ name: 'CsipRetryableServerError' });
    expect(resolveDns).toHaveBeenCalledTimes(3);
  } finally { transport.close(); vi.useRealTimers(); }
});

it('bounds a stalled list GET and releases the next poll', async () => {
  const { transport, poller, session, sink } = fixture();
  const request = transport.request.bind(transport);
  const stalled = fleet(a);
  stalled.devices[0].programs = [{ ...program, controlListHref: '/slow' }];
  let signal: AbortSignal | undefined;
  Object.assign(transport, { timeoutMs: 10 });
  transport.request = (method, href, options) => {
    if (!href.startsWith('/slow')) return request(method, href, options);
    signal = options?.signal;
    return new Promise(() => {});
  };
  vi.useFakeTimers();
  try {
    const first = poller.poll(stalled);
    const second = session().runOnce(fleet(b));
    await vi.advanceTimersByTimeAsync(10);
    expect(sink.dispatch).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
    expect((await first).unresolvedLFDIs).toEqual([a]);
    expect((await second).delivered[0].assignedLFDIs).toEqual([b]);
  } finally { vi.useRealTimers(); }
});

it('aborts registration, update and deletion at the resource deadline', async () => {
  const { resources, transport } = fixture();
  const signals: Array<AbortSignal | undefined> = [];
  Object.assign(transport, { timeoutMs: 10 });
  transport.request = (_, __, options) => { signals.push(options?.signal); return new Promise(() => {}); };
  transport.post = transport.put = (_, __, signal?: AbortSignal) => { signals.push(signal); return new Promise(() => {}); };
  vi.useFakeTimers();
  try {
    const writes = Promise.allSettled([
      resources.createEndDevice('/list', a), resources.putDerStatus('/status', { readingTime: 1 }),
      resources.deleteEndDevice('/device'),
    ]);
    await vi.advanceTimersByTimeAsync(10);
    expect(signals.map(s => s?.aborted)).toEqual([true, true, true]);
    for (const result of await writes) expect(result).toMatchObject({ status: 'rejected', reason: { kind: 'timeout' } });
  } finally { vi.useRealTimers(); }
});

it('copies no recipients on empty flushes after the first scan of four large orders', async () => {
  const { session, store } = fixture();
  const assignedLFDIs = Array.from({ length: 100_000 }, (_, i) => i.toString(16).padStart(40, '0'));
  for (const internalEventId of ['one', 'two', 'three', 'four']) {
    const intent = { ...legacy.intent, internalEventId, assignedLFDIs } as ControlIntent;
    await store.saveControl({ ...legacy, internalEventId, intent, admissionState: 'accepted', finalStatusByLFDI: {} });
  }
  let copies = 0;
  const list = store.listControls.bind(store);
  const load = store.loadControl.bind(store);
  const scans = vi.spyOn(store, 'listControls').mockImplementation(async () => {
    const orders = await list();
    for (const order of orders) copies += order.intent.assignedLFDIs.length;
    return orders;
  });
  vi.spyOn(store, 'loadControl').mockImplementation(async id => {
    const order = await load(id);
    copies += order?.intent.assignedLFDIs.length ?? 0;
    return order;
  });
  const current = session();
  await current.flushResponses();
  expect(copies).toBe(400_000);
  copies = 0;
  for (let i = 0; i < 3; i++) expect(await current.flushResponses()).toEqual({ sent: 0, failed: 0 });
  expect(copies).toBe(0);
  expect(scans).toHaveBeenCalledOnce();
});

it.each([false, true])('keeps silent holds without repeated scans after admission (lost acknowledgement %s)', async lost => {
  const { store, session, sink } = fixture(undefined, '00');
  const current = session();
  const scan = vi.spyOn(store, 'listControls');
  sink.dispatch = async intent => {
    await current.recordOutcome(intent.internalEventId, 'completed', a);
    throw Error('uncertain');
  };
  await current.runOnce(fleet(a));
  sink.reconcile = denied;
  if (lost) {
    const commit = store.completeControlAdmission.bind(store);
    vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (...args) => {
      await commit(...args);
      throw Error('ack');
    });
  }
  scan.mockClear();
  const held = [{ internalEventId: legacy.internalEventId, lFDI: a }];
  expect((await current.runOnce(fleet(a))).responses.held).toEqual(held);
  for (let i = 0; i < 3; i++) expect((await current.flushResponses()).held).toEqual(held);
  // One poll inventory, plus one recovery scan only after the failed store call.
  expect(scan).toHaveBeenCalledTimes(lost ? 2 : 1);
});

it.each(['rejected', 'thrown'])('keeps reporting a stored hold after a lost save confirmation (%s)', async kind => {
  const { store, session } = fixture();
  await store.completeControlAdmission({
    ...structuredClone(legacy) as unknown as StoredControl, finalStatusByLFDI: {},
  }, ([6, 7] as const).map(status => ({
    id: `${legacy.internalEventId}\0${a}\0${status}`, internalEventId: legacy.internalEventId, href: '/reply', sent: false,
    response: { createdDateTime: 150, endDeviceLFDI: a, status, subject: legacy.intent.wireMrid },
  })));
  const save = store.saveControl.bind(store);
  vi.spyOn(store, 'saveControl').mockImplementationOnce(order => {
    const lost = () => { throw new CsipDiscoveryError('lost'); };
    const saved = save(order);
    return kind === 'thrown' ? lost() : saved.then(lost);
  });
  const current = session();
  await current.flushResponses();
  for (let i = 0; i < 2; i++) {
    expect((await current.flushResponses()).held).toEqual([{ internalEventId: legacy.internalEventId, lFDI: a }]);
  }
});

it.each([8, 9, 13, 14, 254] as const)('gives no withdrawal answer or update after a final %i', async status => {
  const { session, store, sink, statuses } = fixture();
  const { delivered: [intent] } = await session().runOnce(fleet(a, b));
  await queueControlResponse(store, intent, status, 260, a);
  await session().runOnce(fleet(b));
  expect(statuses()).toEqual([status]);
  expect(sink.updateLifecycle).not.toHaveBeenCalled();
});

it('keeps a sent 14 of an earlier version as the final answer', async () => {
  const { session, store, statuses } = fixture();
  const intent = { ...legacy.intent, assignedLFDIs: [a, b] } as ControlIntent;
  await store.saveControl({ ...legacy, admissionState: 'accepted', intent } as StoredControl);
  const [effect] = controlResponseEffects({ ...intent, assignedLFDIs: [a] }, 14, 240);
  await store.saveResponseEffect({ ...effect, sent: true });
  await session().runOnce(fleet(b));
  expect(statuses()).toEqual([]);
  expect((await store.loadControl(intent.internalEventId))?.finalStatusByLFDI?.[a]).toBe(14);
});

it('keeps contradictory finals held when the uncertain dispatch turns out rejected', async () => {
  const { session, store, sink, statuses } = fixture();
  const intent = { ...legacy.intent, assignedLFDIs: [a, b] } as ControlIntent;
  await store.saveControl({ ...legacy, admissionState: 'uncertain', intent } as StoredControl);
  for (const status of [3, 7] as const) {
    const [effect] = controlResponseEffects({ ...intent, assignedLFDIs: [a] }, status, 240);
    await store.saveResponseEffect(effect);
  }
  sink.reconcile = async () => ({ status: 'terminal-rejected' });
  const held = [{ internalEventId: intent.internalEventId, lFDI: a }];
  expect((await session().runOnce(fleet(a, b))).responses.held).toEqual(held);
  expect(statuses()).toEqual([]);
  expect(statuses(b)).toEqual([252]);
  const restarted = new Proxy(store, { get: (target, key) => (target as any)[key].bind(target) });
  expect((await fixture(restarted).session().flushResponses()).held).toEqual(held);
});

it.each([5, 11, 12] as const)('sends progress %i queued during the receipt before the final', async progress => {
  const { session, store, resources, statuses } = fixture(undefined, '07');
  let queued = false;
  vi.mocked(resources.postControlResponse).mockImplementation(async () => {
    if (queued) return;
    queued = true;
    const [{ intent }] = await store.listControls();
    await queueControlResponse(store, intent, progress, 251, a);
    await queueControlResponse(store, intent, 14, 252, a);
  });
  await session().runOnce(fleet(a));
  await session().flushResponses();
  expect(statuses()).toEqual([1, progress, 14]);
});

it('answers a recorded departure when the round of the non-admission leaves its device out', async () => {
  const { session, store, sink, statuses } = fixture();
  sink.dispatch = async () => { throw Error('offline'); };
  await session().runOnce(fleet(a, b));
  sink.reconcile = async () => { throw Error('offline'); };
  await session().runOnce({ ...fleet(b), goneLFDIs: [a] });
  const [{ pendingRemovalLFDIs }] = await store.listControls();
  expect(pendingRemovalLFDIs).toEqual([a]);
  sink.reconcile = denied;
  sink.dispatch = vi.fn(accepted);
  await session().runOnce({ ...fleet(b), unknownLFDIs: [a] });
  await session().runOnce(fleet(b));
  expect(vi.mocked(sink.dispatch).mock.calls.map(([intent]) => intent.assignedLFDIs)).toEqual([[b]]);
  expect(statuses()).toEqual([6]);
});

it('groups each departure separately and omits completions before delivery', async () => {
  const { session, store, poller, sink } = fixture();
  const c = 'c'.repeat(40);
  const { delivered: [intent] } = await session().runOnce(fleet(a, b, c));
  await poller.poll(fleet(c));
  await poller.poll(fleet());
  const effects = await store.listPendingLifecycleEffects();
  expect(effects.map(e => e.update.assignedLFDIs)).toEqual([[a, b], [c]]);
  await session().recordOutcome(intent.internalEventId, 'completed', b);
  await session().runOnce(fleet());
  expect(vi.mocked(sink.updateLifecycle).mock.calls.map(([u]) => u.assignedLFDIs)).toEqual([[a], [c]]);
});

it.each(['cancelled', 'superseded', 'withdrawn', 'rejected', 'completed'])('checks revisions without loading a %s order again', async state => {
  const { session, store, poller, sink, serve, transport } = fixture();
  if (state === 'withdrawn') serve(2);
  if (state === 'rejected') sink.dispatch = async () => ({ status: 'terminal-rejected' });
  const { delivered } = await session().runOnce(fleet(a));
  if (state === 'completed') await session().recordOutcome(delivered[0].internalEventId, 'completed');
  if (state === 'cancelled' || state === 'superseded') {
    serve(state === 'cancelled' ? 2 : 4);
    await session().runOnce(fleet(a));
  }
  const load = vi.spyOn(store, 'loadControl');
  await poller.poll(fleet());
  transport.getBodies.set('/events', () => controlXml({ mRID: 'shared', fixedW: 200 }));
  expect((await poller.poll(fleet(a))).rejectedControlMrids).toEqual(['shared']);
  expect(load).not.toHaveBeenCalled();
});

it('admits eligible known members through an assignment failure until confirmed departure', async () => {
  const { session, sink } = fixture();
  const snapshot = fleet(b);
  snapshot.devices.push(
    { lFDI: a, programs: [], unresolved: 'read', lastProgramMrids: ['program'] },
    { lFDI: 'c'.repeat(40), programs: [], unresolved: 'read' },
    { lFDI: 'd'.repeat(40), programs: [], unresolved: 'read', lastProgramMrids: ['program'], eligible: false },
  );
  const { delivered: [intent] } = await session().runOnce(snapshot);
  expect(intent.assignedLFDIs.sort()).toEqual([a, b]);
  await session().runOnce(fleet(b));
  expect(sink.updateLifecycle).toHaveBeenCalledWith(expect.objectContaining({ assignedLFDIs: [a] }));
});
