import { serializeMirrorMeterReading, serializeMirrorMeterReadingList } from '@fortress-csip/protocol';
import { runAdminCommand } from '../../../scripts/server-admin.js';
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
  type ControlSink,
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
    [`<sFDI>45812984496</sFDI><changedTime>${2n ** 63n}</changedTime>`, 'changedTime is outside the signed 64-bit range.'],
    [`<sFDI>45812984496</sFDI><changedTime>${-(2n ** 63n) - 1n}</changedTime>`, 'changedTime is outside the signed 64-bit range.'],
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

  it('accepts complete registrations with optional fields and returns a complete EndDevice in schema order', async () => {
    const persistence = new MemoryPartnerPersistence();
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'test', now: () => 1000 });
    await domain.createConnection('test', AGGREGATOR);
    const capability = await request(app).get('/sep2/capability');
    const href = /EndDeviceListLink href="([^"]+)"/.exec(capability.text)![1];
    const body = `<EndDevice xmlns="urn:ieee:std:2030.5:ns"><lFDI>${DEVICE_ALPHA}</lFDI>`
      + '<sFDI>045812984496</sFDI><changedTime>999</changedTime><enabled>true</enabled></EndDevice>';
    const created = await request(app).post(href).type('application/sep+xml').send(body).expect(201);
    const repeated = await request(app).post(href).type('application/sep+xml').send(body).expect(200);
    expect(repeated.headers.location).toBe(created.headers.location);
    const device = await request(app).get(created.headers.location).expect(200);
    expect(device.text).toContain(`/><lFDI>${DEVICE_ALPHA}</lFDI><sFDI>45812984496</sFDI><changedTime>1000</changedTime><FunctionSetAssignmentsListLink`);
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
      opModFixedW: 3_000,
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
    expect(await session.runOnce(snapshot)).toMatchObject({
      delivered: [expect.objectContaining({ wireMrid: 'device-alpha-discharge' })],
      pollRates: [{ seconds: 30 }],
    });
    expect(dispatched[0].assignedLFDIs).toEqual([DEVICE_ALPHA]);
    await session.recordOutcome(dispatched[0].internalEventId, 'started');
    await session.recordOutcome(dispatched[0].internalEventId, 'completed');
    expect(await session.flushResponses()).toEqual({ sent: 2, failed: 0 });

    const telemetry = new TelemetryPublisher({
      resources,
      source: {
        async read(lFDI) {
          return { timestamp: clock, activePowerW: -2_850, capability: { maxPowerW: 12000 }, status: { stateOfChargePercent: 49 }, extensions: [{ mRID: 'fortress:soh', value: 98, uom: 0 }] };
        },
      },
      now: () => clock,
    });
    const [profile] = await telemetry.discover('/sep2/capability', new Set([DEVICE_ALPHA]));
    const base = deviceAlpha.href.replace(/\/device$/, '');
    const list = await request(app).get(`${base}/ders`).expect(200);
    expect(list.text.match(/<DER\w+Link[^>]*>/g)).toEqual([
      `<DERAvailabilityLink href="${base}/availability"/>`,
      `<DERCapabilityLink href="${base}/capability"/>`,
      `<DERSettingsLink href="${base}/settings"/>`,
      `<DERStatusLink href="${base}/status"/>`,
    ]);
    expect(profile.derStatusHref).toBe(`${base}/status`);
    expect(profile.derCapabilityHref).toBe(`${base}/capability`);
    expect(await telemetry.publish(profile)).toMatchObject({ sent: 4, quarantined: 0 });
    const capability = await request(app).get(profile.derCapabilityHref!).expect(200);
    expect(capability.text).toContain('<rtgMaxW>12000</rtgMaxW>');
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
      opModFixedW: -1_000,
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

  it('returns the pre-upgrade response Location on retries before and after program removal', async () => {
    const now = () => 100;
    const persistence = new MemoryPartnerPersistence({ now });
    const { app, domain } = makePartnerApp({ persistence, now, resolveConnection: () => 'test' });
    await domain.createConnection('test', AGGREGATOR);
    await domain.registerDevice('test', DEVICE_ALPHA);
    const token = 'p-df9f335b5e4a9f159742';
    const id = 'r-b2f1a39c4964983193f7';
    const common = { connectionId: 'test', createdAt: 100, updatedAt: 100 };
    await persistence.put({ ...common, recordType: 'program', id: 'grid', token, mRID: 'AA00', primacy: 0 });
    await persistence.put({
      ...common, recordType: 'control', id: 'legacy', mRID: 'legacy', programId: 'grid', opModFixedW: 0,
      creationTime: 100, start: 100, duration: 60, responseRequired: '03', currentStatus: 1,
    });
    const original = await domain.recordExchange({
      connectionId: 'test', recordType: 'response', id, deviceLfdi: DEVICE_ALPHA, subject: 'legacy', category: 'status-1',
    });
    const send = (destination: string) => request(app).post(`/sep2/r/${destination}/responses`)
      .set('Content-Type', 'application/sep+xml')
      .send(`<DERControlResponse xmlns="urn:ieee:std:2030.5:ns">
        <createdDateTime>100</createdDateTime><endDeviceLFDI>${DEVICE_ALPHA}</endDeviceLFDI>
        <status>1</status><subject>legacy</subject></DERControlResponse>`);
    const location = `/sep2/r/${token}/responses/${id}`;
    await send(token).expect(201).expect('Location', location);
    await domain.removeProgram('test', 'grid');
    await send(token).expect(201).expect('Location', location);
    expect(await domain.responses('test')).toEqual([original]);
    const replacement = await domain.createProgram('test', 'grid', 'AA00');
    await domain.publishControl({
      connectionId: 'test', programId: 'grid', mRID: 'legacy', opModFixedW: 0, start: 100, duration: 60,
    });
    await send(replacement.token).expect(201);
    expect(await domain.responses('test')).toHaveLength(2);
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

describe('assigned grid settings', () => {
  async function setup() {
    let clock = 1_000;
    const now = () => clock;
    const persistence = new MemoryPartnerPersistence({ now });
    const connectionId = 'test';
    const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => connectionId, now });
    await domain.createConnection(connectionId, AGGREGATOR);
    await domain.createProgram(connectionId, 'grid', 'AA00');
    const { device } = await domain.registerDevice(connectionId, DEVICE_ALPHA);
    await domain.registerDevice(connectionId, DEVICE_BETA);
    const admin = (...args: string[]) => runAdminCommand(domain, [
      ...args, '--connection', connectionId, '--program', 'grid',
    ], () => {});
    await admin('assignment', 'move', '--device-token', device.token);
    const server = await listen(app);
    const transport = createCsipTransport({
      baseUrl: `http://localhost:${(server.address() as { port: number }).port}`,
      environment: 'local-test', resolveDns: async () => ['127.0.0.1'],
    });
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport, store });
    const discovery = new AssignmentDiscovery({ resources, store, now });
    const discover = () => discovery.reconcile('/sep2/capability', new Set([DEVICE_ALPHA, DEVICE_BETA]));
    const program = async () => (await discover()).devices.find(d => d.lFDI === DEVICE_ALPHA)!.programs[0];
    const sink = {
      dispatch: vi.fn<ControlSink['dispatch']>().mockResolvedValue({ status: 'accepted' }),
      reconcile: vi.fn<ControlSink['reconcile']>().mockResolvedValue({ status: 'accepted' }),
      async updateLifecycle() {},
    };
    const session = new CsipSession({ connectionId, resources, store, now, sink });
    return {
      admin, domain, device, resources, session, discover, program, persistence, transport, sink, store,
      advance(seconds: number) { clock += seconds; },
    };
  }

  const curve = (mRID: string, y: number) => JSON.stringify({
    mRID, xMultiplier: -1, yMultiplier: 0, yRefType: 1, openLoopTms: 5,
    CurveData: [{ xvalue: 920, yvalue: 30 }, { xvalue: 1080, yvalue: y }],
  });

  it.each([
    ['--volt-var', 'opModVoltVar', 11, -30],
    ['--volt-watt', 'opModVoltWatt', 12, 0],
  ] as const)('reads the default, timed %s event, fallback and withdrawal through discovered links', async (flag, mode, curveType, y) => {
    const { admin, resources, session, discover, program, advance, transport, persistence } = await setup();
    try {
      await admin('default', 'publish', '--mrid', 'AA01', flag, curve('BB01', y));
      const { defaultControlHref, controlListHref } = await program();
      const initial = await resources.defaultDerControl(defaultControlHref!);
      const href = initial.DERControlBase[mode]!;
      expect(initial.mRID).toBe('AA01');
      expect(await resources.derCurve(href)).toMatchObject({ ...JSON.parse(curve('BB01', y)), curveType, href, creationTime: 1000 });
      expect((await resources.derControls(controlListHref)).items).toEqual([]);

      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1010', '--duration', '60', flag, curve('BB02', 10));
      const [scheduled] = (await resources.derControls(controlListHref)).items;
      expect(scheduled).toMatchObject({ responseRequired: '07', EventStatus: { currentStatus: 0, dateTime: 1000 } });
      advance(10);
      expect((await transport.get(scheduled.href!)).body).toContain('<currentStatus>1</currentStatus>');
      const { delivered } = await session.runOnce(await discover());
      expect(delivered).toMatchObject([{ assignedLFDIs: [DEVICE_ALPHA], wireMrid: 'AA02', eventStatus: 1 }]);
      const eventHref = delivered[0].control[mode]!;
      expect(eventHref).not.toBe(href);
      expect(await resources.derCurve(eventHref)).toMatchObject({ ...JSON.parse(curve('BB02', 10)), curveType });
      const other = makePartnerApp({ persistence, resolveConnection: () => 'other' });
      await other.domain.createConnection('other', 'b'.repeat(40));
      const unauthenticated = makePartnerApp({ persistence, resolveConnection: () => undefined });
      for (const path of [defaultControlHref!, href, eventHref, scheduled.href!]) {
        expect((await request(unauthenticated.app).get(path)).status).toBe(401);
        expect((await request(other.app).get(path)).status).toBe(404);
      }
      await session.recordOutcome(delivered[0].internalEventId, 'started');
      advance(60);
      await session.recordOutcome(delivered[0].internalEventId, 'completed');
      expect(await session.flushResponses()).toEqual({ sent: 2, failed: 0 });
      expect((await resources.derControls(controlListHref)).items).toEqual([]);
      await expect(resources.derCurve(eventHref)).rejects.toMatchObject({ status: 404 });
      expect(await resources.defaultDerControl((await program()).defaultControlHref!)).toEqual(initial);
      expect((await resources.derCurve(href)).mRID).toBe('BB01');

      await admin('default', 'withdraw');
      expect((await program()).defaultControlHref).toBeUndefined();
      await expect(resources.defaultDerControl(defaultControlHref!)).rejects.toMatchObject({ status: 404 });
      await expect(resources.derCurve(href)).rejects.toMatchObject({ status: 404 });
    } finally {
      transport.close();
    }
  });

  it.each([
    ['--volt-var', curve('BB01', -30)],
    ['--volt-watt', curve('BB01', 0)],
    ['--fixed-pf', JSON.stringify({ displacement: 950, multiplier: -3, excitation: false })],
  ])('withdraws pending and reconciles uncertain %s admissions at interval end', async (flag, setting) => {
    const { admin, session, discover, advance, transport, sink, store } = await setup();
    try {
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1000', '--duration', '60', flag, setting);
      const snapshot = await discover();
      sink.dispatch.mockRejectedValueOnce(new Error('unknown admission'));
      expect((await session.runOnce(snapshot)).failedDeliveries).toBe(1);
      const [uncertain] = await store.listPendingControls();
      await store.saveControl({
        ...uncertain, internalEventId: 'pending', admissionState: 'pending',
        intent: { ...uncertain.intent, internalEventId: 'pending', wireMrid: 'AA03' },
      });
      advance(60);
      sink.reconcile.mockResolvedValueOnce({ status: 'not-admitted' });
      expect(await session.runOnce(snapshot)).toMatchObject({ delivered: [], failedDeliveries: 0 });
      expect(sink.dispatch).toHaveBeenCalledTimes(1);
      expect(sink.reconcile).toHaveBeenCalledExactlyOnceWith(uncertain.intent);
      expect(await store.listPendingControls()).toEqual([]);
    } finally {
      transport.close();
    }
  });

  it('keeps fixed-power events active and listed until normal history cleanup', async () => {
    const { admin, resources, program, advance, transport, domain } = await setup();
    try {
      const { controlListHref } = await program();
      await admin('control', 'publish', '--mrid', 'legacy', '--start', '1010', '--duration', '60', '--fixed-w', '0');
      const list = () => resources.derControls(controlListHref);
      const original = (await list()).items[0];
      expect(original).toMatchObject({
        mRID: 'legacy', responseRequired: '03', EventStatus: { currentStatus: 1 }, DERControlBase: { opModFixedW: 0 },
      });
      advance(70);
      expect((await list()).items).toEqual([original]);
      await domain.completeControl('test', 'legacy');
      advance(1);
      expect((await list()).items).toHaveLength(1);
    } finally {
      transport.close();
    }
  });

  it('keeps a scheduled cancellation visible through its interval without dispatching it', async () => {
    const { admin, resources, session, discover, program, advance, transport } = await setup();
    try {
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1010', '--duration', '60', '--volt-var', curve('BB02', -30));
      const { controlListHref } = await program();
      const [scheduled] = (await resources.derControls(controlListHref)).items;
      const acknowledgement = await transport.post(scheduled.replyTo!, `<DERControlResponse xmlns="urn:ieee:std:2030.5:ns">
        <createdDateTime>1000</createdDateTime><endDeviceLFDI>${DEVICE_ALPHA}</endDeviceLFDI>
        <status>11</status><subject>AA02</subject></DERControlResponse>`);
      expect(acknowledgement.status).toBe(201);
      await admin('control', 'cancel', '--mrid', 'AA02');
      advance(10);
      await admin('control', 'cancel', '--mrid', 'AA02');
      expect((await resources.derControls(controlListHref)).items).toEqual([
        { ...scheduled, EventStatus: { ...scheduled.EventStatus, currentStatus: 2 } },
      ]);
      expect((await session.runOnce(await discover())).delivered).toEqual([]);
      advance(60);
      expect((await resources.derControls(controlListHref)).items).toEqual([]);
    } finally {
      transport.close();
    }
  });

  it('cancels the same fixed PF event once and leaves the default available', async () => {
    const { admin, resources, session, discover, program, transport } = await setup();
    try {
      const pf = { displacement: 950, multiplier: -3, excitation: false };
      await admin('default', 'publish', '--mrid', 'AA01', '--fixed-pf', JSON.stringify(pf));
      const { controlListHref, defaultControlHref } = await program();
      const initial = await resources.defaultDerControl(defaultControlHref!);
      expect(initial.DERControlBase).toEqual({ opModFixedPFInjectW: pf });
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1000', '--fixed-pf', JSON.stringify({ ...pf, excitation: true }));
      const snapshot = await discover();
      const { delivered } = await session.runOnce(snapshot);
      expect(delivered[0].control).toEqual({ opModFixedPFInjectW: { ...pf, excitation: true } });
      await admin('control', 'cancel', '--mrid', 'AA02');
      expect((await resources.derControls(controlListHref)).items).toMatchObject([{ mRID: 'AA02', EventStatus: { currentStatus: 2 } }]);
      expect((await session.runOnce(snapshot)).lifecycleUpdates).toMatchObject([{ wireMrid: 'AA02', kind: 'cancelled' }]);
      expect((await session.runOnce(snapshot)).lifecycleUpdates).toEqual([]);
      expect(await resources.defaultDerControl(defaultControlHref!)).toEqual(initial);
      await admin('default', 'withdraw');
      expect((await program()).defaultControlHref).toBeUndefined();
    } finally {
      transport.close();
    }
  });

  it.each([
    ['--fixed-w', '0'],
    ['--volt-var', curve('BB02', -30)],
    ['--volt-watt', curve('BB02', 0)],
    ['--fixed-pf', JSON.stringify({ displacement: 950, multiplier: -3, excitation: false })],
  ])('delivers the owed %s cancellation after unassignment and program cleanup', async (flag, value) => {
    const { admin, domain, device, session, discover, resources, transport, store, advance } = await setup();
    try {
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1000', flag, value);
      const { delivered } = await session.runOnce(await discover());
      expect(delivered).toMatchObject([{ wireMrid: 'AA02' }]);
      const replyTo = delivered[0].replyTo!;
      await admin('assignment', 'remove', '--device-token', device.token);
      await admin('program', 'remove');
      expect(await domain.controls('test')).toEqual([]);
      const result = await session.runOnce(await discover());
      expect(result.lifecycleUpdates).toMatchObject([{ wireMrid: 'AA02', kind: 'cancelled' }]);
      expect(result.responses).toEqual({ sent: 1, failed: 0 });
      expect(await store.listPendingResponses()).toEqual([]);
      expect(await domain.responses('test')).toContainEqual(expect.objectContaining({
        category: 'status-6', subject: 'AA02', deviceLfdi: DEVICE_ALPHA,
      }));
      await domain.createProgram('test', 'grid', 'AA00');
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1000', flag, value);
      const response = { createdDateTime: 1000, endDeviceLFDI: DEVICE_ALPHA, status: 6 as const, subject: 'AA02' };
      expect((await resources.postControlResponse(replyTo, response)).status).toBe(201);
      expect((await domain.controls('test'))[0].completedAt).toBeUndefined();
      expect(await domain.responses('test')).toHaveLength(2);
      await expect(resources.postControlResponse(replyTo, { ...response, subject: 'AA03' })).rejects.toMatchObject({ status: 404 });
      await expect(resources.postControlResponse(replyTo, { ...response, endDeviceLFDI: '3'.repeat(40) })).rejects.toMatchObject({ status: 422 });
      advance(30 * 24 * 60 * 60);
      await expect(resources.postControlResponse(replyTo, response)).rejects.toMatchObject({ status: 404 });
    } finally {
      transport.close();
    }
  });

  it('allows cancellation after the previous device reports stand-down on an assignment move', async () => {
    const { admin, domain, session, discover, resources, transport } = await setup();
    try {
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1000', '--volt-var', curve('BB02', -30));
      const { delivered } = await session.runOnce(await discover());
      expect(delivered).toMatchObject([{ wireMrid: 'AA02', assignedLFDIs: [DEVICE_ALPHA] }]);
      await domain.moveAssignment('test', 'grid', DEVICE_BETA);
      const moved = await discover();
      const result = await session.runOnce(moved);
      expect(result.responses).toEqual({ sent: 1, failed: 0 });
      expect(await domain.responses('test')).toContainEqual(expect.objectContaining({
        category: 'status-6', deviceLfdi: DEVICE_ALPHA, subject: 'AA02',
      }));
      const { controlListHref } = moved.devices.find(device => device.lFDI === DEVICE_BETA)!.programs[0];
      expect((await resources.derControls(controlListHref)).items).toMatchObject([{ EventStatus: { currentStatus: 1 } }]);
      await admin('control', 'cancel', '--mrid', 'AA02');
      expect((await resources.derControls(controlListHref)).items).toMatchObject([{ EventStatus: { currentStatus: 2 } }]);
    } finally {
      transport.close();
    }
  });

  it('exposes no program to an unassigned device and cleans up only the selected program', async () => {
    const { admin, domain, device, discover, program, resources, transport } = await setup();
    try {
      await admin('default', 'publish', '--mrid', 'AA01', '--volt-var', curve('BB01', -30));
      await admin('control', 'publish', '--mrid', 'AA02', '--start', '1000', '--fixed-w', '0');
      const { controlListHref } = await program();
      expect((await discover()).devices.find(d => d.lFDI === DEVICE_BETA)?.programs).toEqual([]);
      await expect(admin('program', 'remove')).rejects.toThrow(/assignment/);
      const other = await domain.device('test', DEVICE_BETA);
      await expect(admin('assignment', 'remove', '--device-token', other!.token)).rejects.toThrow(/not assigned/);
      await admin('assignment', 'remove', '--device-token', device.token);
      expect((await discover()).devices.map(d => d.programs)).toEqual([[], []]);
      await admin('program', 'remove');
      await expect(resources.derControls(controlListHref)).rejects.toMatchObject({ status: 404 });
      expect(await domain.controls('test', 'grid')).toEqual([]);
      expect(await domain.devices('test')).toHaveLength(2);
    } finally {
      transport.close();
    }
  });
});

it('updates a registered mirror atomically from a list or a single reading', async () => {
  const now = () => 100;
  const persistence = new MemoryPartnerPersistence({ now });
  const { app, domain } = makePartnerApp({ persistence, resolveConnection: () => 'test', now });
  await domain.createConnection('test', AGGREGATOR);
  await domain.registerDevice('test', DEVICE_ALPHA);
  const { mirror } = await domain.registerMirror('test', {
    deviceLFDI: DEVICE_ALPHA, mRID: 'AA', MirrorMeterReadings: [],
    MirrorMeterReadingDefinitions: ['01', '02'].map(mRID => ({ mRID, ReadingType: { uom: 38, phase: 1 } })),
  });
  const reading = (mRID: string, value: number) => ({
    mRID, ReadingType: { uom: 38 as const, phase: 1 }, Reading: { value, timePeriod: { start: 10, duration: 60 } },
  });
  const post = (xml: string) => request(app).post(`/sep2/r/${mirror.token}/mirror`).type('application/sep+xml').send(xml);
  const values = async () => (await domain.mirrors('test'))[0].readings.map(r => r.latest?.value);
  await post(serializeMirrorMeterReading(reading('01', 1))).expect(204);
  await post(serializeMirrorMeterReadingList([reading('01', 2), reading('02', 3)])).expect(204);
  expect(await values()).toEqual([2, 3]);
  const bad = reading('02', 5);
  bad.ReadingType.phase = 2;
  await post(serializeMirrorMeterReadingList([reading('01', 4), bad])).expect(422);
  await post(serializeMirrorMeterReadingList([reading('01', 4), reading('03', 5)])).expect(422);
  await post(serializeMirrorMeterReadingList([reading('01', 4), bad]).replace('<value>5</value>', '')).expect(400);
  await post(serializeMirrorMeterReadingList([reading('01', 4), reading('02', 1.5)])).expect(400);
  expect(await values()).toEqual([2, 3]);
  expect(await domain.telemetry('test')).toHaveLength(2);
});
