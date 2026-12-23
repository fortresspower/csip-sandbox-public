import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import request from 'supertest';
import {
  AssignmentDiscovery,
  createCsipTransport,
  CsipDiscoveryError,
  CsipSession,
  EndDeviceEnrollment,
  MemorySessionStore,
  ResourceClient,
  TelemetryPublisher,
  telemetryReadingIdentity,
  type ControlIntent,
} from '@fortress-csip/client-core';
import { makePartnerApp } from '../src/partner-app.js';
import { createMemoryPersistenceState, MemoryPartnerPersistence } from '../src/persistence/memory.js';
import type { PartnerPersistence } from '../src/persistence/port.js';

const AGGREGATOR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEVICE_ALPHA = '1111111111111111111111111111111111111111';
const DEVICE_BETA = '2222222222222222222222222222222222222222';
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

describe('production-shaped partner loop', () => {
  it('serves an IEEE 2030.5 DeviceCapability with an attribute poll rate', async () => {
    const persistence = new MemoryPartnerPersistence();
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'partner-a' });
    await domain.createConnection('partner-a', AGGREGATOR);

    const capability = await request(app).get('/sep2/capability');

    expect(capability.status).toBe(200);
    expect(capability.text).toContain(
      '<DeviceCapability xmlns="urn:ieee:std:2030.5:ns" pollRate="30">',
    );
    expect(capability.text).not.toContain('<pollRate>');
  });

  it.each([
    ['<changedTime>1</changedTime>', 'sFDI is required.'],
    ['<sFDI>45812984496</sFDI>', 'changedTime is required.'],
    ['<sFDI>45812984497</sFDI><changedTime>1</changedTime>', 'sFDI does not match lFDI.'],
    ['<sFDI>190</sFDI><changedTime>1</changedTime>', 'sFDI does not match lFDI.'],
    ['<sFDI>45812984496</sFDI><changedTime>1.5</changedTime>', 'changedTime must be an integer.'],
  ])('rejects invalid registration fields before storage (%s)', async (fields, reason) => {
    const persistence = new MemoryPartnerPersistence();
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'partner-a' });
    await domain.createConnection('partner-a', AGGREGATOR);
    const capability = await request(app).get('/sep2/capability');
    const listHref = /EndDeviceListLink href="([^"]+)"/.exec(capability.text)![1];
    const response = await request(app).post(listHref).type('application/sep+xml')
      .send(`<EndDevice xmlns="urn:ieee:std:2030.5:ns"><lFDI>${DEVICE_ALPHA}</lFDI>${fields}</EndDevice>`);
    expect(response.status).toBe(400);
    expect(response.type).toBe('text/plain');
    expect(response.text).toBe(reason);
    expect(await domain.devices('partner-a')).toHaveLength(0);
  });

  it('discovers variable paths, enrolls devices, follows assignment moves, and records responses and telemetry', async () => {
    let clock = 1_725_000_000;
    const state = createMemoryPersistenceState();
    const persistence = new MemoryPartnerPersistence({ state, now: () => clock });
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'partner-a', now: () => clock });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.createProgram('partner-a', 'dispatch', 'remote-dispatch', 3);
    const server = await listen(app);
    const baseUrl = `http://localhost:${(server.address() as { port: number }).port}`;
    const transport = createCsipTransport({
      baseUrl,
      environment: 'local-test',
      resolveDns: async () => ['127.0.0.1'],
    });
    const sessionStore = new MemorySessionStore();
    const resources = new ResourceClient({ transport, store: sessionStore });
    const enrollment = new EndDeviceEnrollment({ resources, store: sessionStore });

    const { EndDeviceListLink } = await resources.deviceCapability('/sep2/capability');
    const thin = `<EndDevice xmlns="urn:ieee:std:2030.5:ns"><lFDI>${DEVICE_ALPHA}</lFDI></EndDevice>`;
    await expect(transport.post(EndDeviceListLink!, thin)).rejects.toMatchObject({
      status: 400, responseContentType: 'text/plain; charset=utf-8', responseBody: 'sFDI is required.',
    });
    const deviceAlpha = await enrollment.reconcile('/sep2/capability', DEVICE_ALPHA);
    const repeated = await resources.createEndDevice(EndDeviceListLink!, DEVICE_ALPHA);
    expect(repeated.status).toBe(200);
    expect(repeated.headers.location).toBe(deviceAlpha.href);
    expect(await domain.devices('partner-a')).toHaveLength(1);
    const deviceBeta = await enrollment.reconcile('/sep2/capability', DEVICE_BETA);
    expect(deviceAlpha.href).not.toMatch(/\/\d+(?:\/|$)/);
    expect(deviceBeta.href).not.toBe(deviceAlpha.href);
    await domain.moveAssignment('partner-a', 'dispatch', DEVICE_ALPHA);

    const discovery = new AssignmentDiscovery({ resources, store: sessionStore });
    let snapshot = await discovery.reconcile('/sep2/capability', new Set([DEVICE_ALPHA, DEVICE_BETA]));
    expect(snapshot.devices.find((device) => device.lFDI === DEVICE_ALPHA)?.programs).toHaveLength(1);
    expect(snapshot.devices.find((device) => device.lFDI === DEVICE_BETA)?.programs).toHaveLength(0);

    await domain.publishControl({
      connectionId: 'partner-a',
      programId: 'dispatch',
      mRID: 'device-alpha-discharge',
      start: clock,
      duration: 300,
      opModFixedW: -3_000,
    });
    const dispatched: ControlIntent[] = [];
    const session = new CsipSession({
      connectionId: 'partner-a',
      resources,
      store: sessionStore,
      now: () => clock,
      sink: {
        async dispatch(intent) {
          dispatched.push(intent);
          return { status: 'accepted' as const };
        },
        async reconcile() { return { status: 'accepted' as const }; },
        async updateLifecycle() {},
      },
    });
    expect(await session.runOnce(snapshot)).toMatchObject({ delivered: [expect.objectContaining({ wireMrid: 'device-alpha-discharge' })] });
    expect(dispatched[0].assignedLFDIs).toEqual([DEVICE_ALPHA]);
    await session.recordOutcome(dispatched[0].internalEventId, 'started');
    await session.recordOutcome(dispatched[0].internalEventId, 'completed');
    expect(await session.flushResponses()).toEqual({ sent: 2, failed: 0 });

    const telemetry = new TelemetryPublisher({
      resources,
      source: {
        async read(lFDI) {
          return { timestamp: clock, activePowerW: -2_850, status: { stateOfChargePercent: 49 }, extensions: [{ mRID: 'fortress:soh', value: 98, uom: 0 }] };
        },
      },
      now: () => clock,
    });
    const [profile] = await telemetry.discover('/sep2/capability', new Set([DEVICE_ALPHA]));
    expect(await telemetry.publish(profile)).toMatchObject({ sent: 3, quarantined: 0 });
    expect((await domain.responses('partner-a')).map((entry) => entry.category)).toEqual(expect.arrayContaining([
      'status-1', 'status-2', 'status-3',
    ]));
    const responseHref = dispatched[0].replyTo!;
    await resources.postControlResponse(responseHref, {
      createdDateTime: clock,
      endDeviceLFDI: DEVICE_ALPHA,
      status: 3,
      subject: 'device-alpha-discharge',
    });
    expect(await domain.responses('partner-a')).toHaveLength(3);
    expect((await domain.telemetry('partner-a')).map((entry) => entry.category)).toEqual(expect.arrayContaining([
      'mup-standard', 'mup-extensions', 'der-status',
    ]));

    await domain.moveAssignment('partner-a', 'dispatch', DEVICE_BETA);
    clock += 300;
    snapshot = await discovery.reconcile('/sep2/capability', new Set([DEVICE_ALPHA, DEVICE_BETA]));
    expect(snapshot.devices.find((device) => device.lFDI === DEVICE_ALPHA)?.programs).toHaveLength(0);
    expect(snapshot.devices.find((device) => device.lFDI === DEVICE_BETA)?.programs).toHaveLength(1);
    await domain.publishControl({
      connectionId: 'partner-a',
      programId: 'dispatch',
      mRID: 'device-beta-charge',
      start: clock,
      duration: 300,
      opModFixedW: 1_000,
    });
    await session.runOnce(snapshot);
    expect(dispatched.at(-1)).toMatchObject({ wireMrid: 'device-beta-charge', assignedLFDIs: [DEVICE_BETA] });
    transport.close();
  });

  it('exposes only health and authenticated SEP resources on the production app', async () => {
    const persistence = new MemoryPartnerPersistence();
    const authorized = makePartnerApp({ persistence, resolveConnection: () => 'partner-a' });
    await authorized.domain.createConnection('partner-a', AGGREGATOR);
    expect((await request(authorized.app).get('/healthz')).body).toEqual({ status: 'ok' });
    expect((await request(authorized.app).get('/')).status).toBe(404);
    expect((await request(authorized.app).get('/test/controls')).status).toBe(404);
    expect((await request(authorized.app).post('/test/dercontrol')).status).toBe(404);

    const unauthenticated = makePartnerApp({ persistence, resolveConnection: () => undefined });
    expect((await request(unauthenticated.app).get('/sep2/capability')).status).toBe(401);
  });

  it('cannot use one authenticated connection to post against another connection resource', async () => {
    const persistence = new MemoryPartnerPersistence();
    const { app, domain } = makePartnerApp({
      persistence,
      resolveConnection: (incoming) => incoming.header('x-test-connection'),
    });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.createConnection('partner-b', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    const { device } = await domain.registerDevice('partner-a', DEVICE_ALPHA);
    const status = '<DERStatus xmlns="urn:ieee:std:2030.5:ns"><readingTime>1</readingTime></DERStatus>';

    expect((await request(app).put(`/sep2/r/${device.token}/status`)
      .set('x-test-connection', 'partner-b')
      .set('Content-Type', 'application/sep+xml')
      .send(status)).status).toBe(404);
    expect(await domain.telemetry('partner-a')).toHaveLength(0);
    expect(await domain.telemetry('partner-b')).toHaveLength(0);
  });

  it('expires a control after a terminal declined response', async () => {
    let clock = 100;
    const persistence = new MemoryPartnerPersistence({ now: () => clock });
    const { app, domain } = makePartnerApp({
      persistence,
      resolveConnection: () => 'partner-a',
      now: () => clock,
      retention: { historySeconds: 30 },
    });
    await domain.createConnection('partner-a', AGGREGATOR);
    const program = await domain.createProgram('partner-a', 'dispatch', 'remote-dispatch');
    await domain.registerDevice('partner-a', DEVICE_ALPHA);
    await domain.moveAssignment('partner-a', 'dispatch', DEVICE_ALPHA);
    await domain.publishControl({
      connectionId: 'partner-a',
      programId: 'dispatch',
      mRID: 'declined-control',
      start: clock,
      duration: 300,
      opModFixedW: -500,
    });

    const response = await request(app)
      .post(`/sep2/r/${program.token}/responses`)
      .set('Content-Type', 'application/sep+xml')
      .send(`<?xml version="1.0"?><DERControlResponse xmlns="urn:ieee:std:2030.5:ns">
        <createdDateTime>${clock}</createdDateTime><endDeviceLFDI>${DEVICE_ALPHA}</endDeviceLFDI>
        <status>4</status><subject>declined-control</subject></DERControlResponse>`);
    expect(response.status).toBe(201);

    clock = 131;
    expect(await domain.controls('partner-a')).toHaveLength(0);
  });

  it('redacts unexpected persistence failures as server errors', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('DynamoDB table secret-name throttled');
    failure.name = 'ThrottlingException';
    const broken = {
      async get() { throw failure; },
      async list() { throw failure; },
      async put() { throw failure; },
      async delete() { throw failure; },
      async createConnectionWithIdentity() { throw failure; },
      async authorizeConnectionIdentity() { throw failure; },
      async revokeConnectionIdentity() { throw failure; },
      async findConnectionByAggregatorLfdi() { throw failure; },
    } as PartnerPersistence;
    const { app } = makePartnerApp({ persistence: broken, resolveConnection: () => 'partner-a' });
    const response = await request(app).get('/sep2/capability');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'internal server error' });
    expect(response.text).not.toContain('secret-name');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('"category":"persistence_throttled"'));
    logged.mockRestore();
  });

  it.each(['publish', 'runDue'] as const)('%s rejects another device’s reading routes before posting', async (method) => {
    const clock = 1_725_000_000;
    const persistence = new MemoryPartnerPersistence({ now: () => clock });
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'partner-a', now: () => clock });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.registerDevice('partner-a', DEVICE_ALPHA);
    await domain.registerDevice('partner-a', DEVICE_BETA);
    const server = await listen(app);
    const transport = createCsipTransport({
      baseUrl: `http://localhost:${(server.address() as { port: number }).port}`,
      environment: 'local-test',
      resolveDns: async () => ['127.0.0.1'],
    });
    const resources = new ResourceClient({ transport, store: new MemorySessionStore() });
    try {
      const telemetry = new TelemetryPublisher({
        resources,
        source: { async read(lFDI) { return { timestamp: clock, activePowerW: lFDI === DEVICE_BETA ? 42 : 9876 }; } },
        now: () => clock,
        staggerInitialRun: false,
      });
      const [alpha] = await telemetry.discover('/sep2/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
      const [beta] = await telemetry.discover('/sep2/capability', new Set([DEVICE_BETA]), { registerReadingTypes: true });
      expect(await telemetry.publish(beta)).toMatchObject({ sent: 1 });
      const mixed = { ...alpha, readingRoutes: beta.readingRoutes };
      const post = vi.spyOn(transport, 'post');
      const result = method === 'publish' ? telemetry.publish(mixed) : telemetry.runDue([mixed]);
      await expect.soft(result).rejects.toThrow(CsipDiscoveryError);
      const power = beta.readingRoutes!.find(({ field }) => field === 'activePowerW')!;
      const point = await resources.mirrorUsagePoint(power.href);
      expect(point.MirrorMeterReadings[0].Reading.value).toBe(42);
      expect(post).not.toHaveBeenCalled();
    } finally {
      transport.close();
    }
  });

  it('registers each reading type on its own Location and reads back published readings and the full DERStatus', async () => {
    let clock = 1_725_000_000;
    const persistence = new MemoryPartnerPersistence({ now: () => clock });
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'partner-a', now: () => clock });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.registerDevice('partner-a', DEVICE_ALPHA);
    await domain.registerDevice('partner-a', DEVICE_BETA);
    const server = await listen(app);
    const transport = createCsipTransport({
      baseUrl: `http://localhost:${(server.address() as { port: number }).port}`,
      environment: 'local-test',
      resolveDns: async () => ['127.0.0.1'],
    });
    const resources = new ResourceClient({ transport, store: new MemorySessionStore() });
    const sample = {
      timestamp: clock,
      activePowerW: -2_850,
      reactivePowerVar: 120,
      frequencyHz: 60.01,
      voltageV: 241.3,
      status: {
        operationalMode: 2,
        connectionStatus: 0b111,
        stateOfChargePercent: 57.3,
        storageConnectionStatus: 0b111,
        localControlModeStatus: 1,
        manufacturerStatus: 'OK',
        inverterStatus: 4,
        storageModeStatus: 1,
      },
    };
    const telemetry = new TelemetryPublisher({ resources, source: { async read() { return sample; } }, now: () => clock });

    const [profile] = await telemetry.discover('/sep2/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
    const [again] = await telemetry.discover('/sep2/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
    expect(again).toEqual(profile);
    expect(new Set(profile.readingRoutes!.map(({ href }) => href)).size).toBe(4);
    expect(profile.readingRoutes!.every(({ intervalSeconds }) => intervalSeconds === 60)).toBe(true);
    const mirrors = await domain.mirrors('partner-a');
    expect(mirrors.map(({ deviceLfdi }) => deviceLfdi)).toEqual([DEVICE_ALPHA, DEVICE_ALPHA, DEVICE_ALPHA, DEVICE_ALPHA]);

    const standard = { ...profile, statusEncoding: 'standard' as const };
    expect(await telemetry.publish(standard)).toMatchObject({ sent: 5, quarantined: 0 });
    const decoded = { activePowerW: -2_850, reactivePowerVar: 120, frequencyHz: 60.01, voltageV: 241.3 };
    for (const route of profile.readingRoutes!) {
      const usagePoint = await resources.mirrorUsagePoint(route.href);
      expect(usagePoint).toMatchObject({ mRID: telemetryReadingIdentity(DEVICE_ALPHA, route.field).usagePointMrid, deviceLFDI: DEVICE_ALPHA });
      const [reading] = usagePoint.MirrorMeterReadings;
      expect(reading.mRID).toBe(route.readingMrid);
      expect(reading.Reading.timePeriod.start).toBe(clock);
      expect(reading.Reading.value * 10 ** (reading.ReadingType.powerOfTenMultiplier ?? 0)).toBeCloseTo(decoded[route.field], 6);
    }

    const status = await resources.derStatus(profile.derStatusHref!, { encoding: 'standard' });
    expect(status).toEqual({
      readingTime: clock,
      operationalModeStatus: { dateTime: clock, value: 2 },
      genConnectStatus: { dateTime: clock, value: 7 },
      stateOfChargeStatus: { dateTime: clock, value: 5730 },
      storConnectStatus: { dateTime: clock, value: 7 },
      localControlModeStatus: { dateTime: clock, value: 1 },
      manufacturerStatus: { dateTime: clock, value: 'OK' },
      inverterStatus: { dateTime: clock, value: 4 },
      storageModeStatus: { dateTime: clock, value: 1 },
    });
    const telemetryRecords = await domain.telemetry('partner-a');
    expect(telemetryRecords.every(({ deviceLfdi }) => deviceLfdi === DEVICE_ALPHA)).toBe(true);
    expect(telemetryRecords.filter(({ category }) => category === 'mirror-registration')).toHaveLength(4);
    expect(telemetryRecords.filter(({ category }) => category === 'mirror-reading')).toHaveLength(4);

    // Re-registering the same definition keeps one resource; another device cannot take its mRID.
    const conflicting = {
      mRID: profile.readingRoutes![0].usagePointMrid,
      deviceLFDI: DEVICE_BETA,
      MirrorMeterReadings: [],
      MirrorMeterReadingDefinitions: [{ mRID: 'AA', ReadingType: { uom: 38 as const } }],
    };
    const listHref = (await resources.deviceCapability('/sep2/capability')).MirrorUsagePointListLink!;
    await expect(resources.registerMirrorUsagePoint(listHref, conflicting)).rejects.toMatchObject({ status: 409 });
    await expect(resources.registerMirrorUsagePoint(listHref, { ...conflicting, deviceLFDI: DEVICE_ALPHA }))
      .rejects.toThrow(/returned 204, not 201/);
    expect(await domain.mirrors('partner-a')).toHaveLength(4);
    await domain.deleteDevice('partner-a', DEVICE_ALPHA);
    expect(await domain.mirrors('partner-a')).toHaveLength(0);
    await expect(resources.mirrorUsagePoint(profile.readingRoutes![0].href)).rejects.toMatchObject({ status: 404 });
    await domain.registerDevice('partner-a', DEVICE_ALPHA);
    expect(await domain.derStatus('partner-a', DEVICE_ALPHA)).toBeUndefined();
    transport.close();
  });

  it('supports bounded list pagination without numeric resource identities', async () => {
    const persistence = new MemoryPartnerPersistence();
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'partner-a' });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.registerDevice('partner-a', DEVICE_ALPHA);
    await domain.registerDevice('partner-a', DEVICE_BETA);
    const capability = await request(app).get('/sep2/capability');
    const listHref = /EndDeviceListLink href="([^"]+)"/.exec(capability.text)?.[1];
    expect(listHref).toMatch(/^\/sep2\/r\/c-[0-9a-f]+\/devices$/);
    const first = await request(app).get(`${listHref}?s=0&l=1`);
    expect(first.text).toContain('all="2"');
    expect(first.text).toContain('results="1"');
    expect(first.text).toContain('rel="next"');
    expect(first.text).toContain('s=1&amp;l=1');
    const defaultPage = await request(app).get(listHref!);
    expect(defaultPage.text).toContain('results="2"');
    expect(defaultPage.text).not.toContain('rel="next"');
    const tooLarge = await request(app).get(`${listHref}?s=0&l=501`);
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body).toEqual({ error: 'l must be between 1 and 500' });
  });
});

async function listen(app: ReturnType<typeof makePartnerApp>['app']): Promise<Server> {
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  servers.push(server);
  return server;
}
