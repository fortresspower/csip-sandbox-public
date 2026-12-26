import { describe, expect, it } from 'vitest';
import {
  CsipDiscoveryError,
  CsipRetryableServerError,
  MemorySessionStore,
  ResourceClient,
  TelemetryPublisher,
  telemetryReadingIdentity,
  type TelemetryMeterField,
  type TelemetryProfile,
  type TelemetrySample,
} from '../src/index.js';
import { DEVICE_ALPHA, DEVICE_BETA, MirrorServer, provisionedUsagePoint } from './mirror-server.js';

const T0 = 1_725_000_000;
const RATES: Record<TelemetryMeterField, number> = { activePowerW: 60, reactivePowerVar: 120, frequencyHz: 60, voltageV: 30 };
const DESCRIPTIONS: Record<TelemetryMeterField, string> = {
  activePowerW: 'Active power',
  reactivePowerVar: 'Reactive power',
  frequencyHz: 'Frequency',
  voltageV: 'Phase A-to-neutral voltage',
};
const EXPECTED_TYPES: Record<TelemetryMeterField, { uom: 38 | 63 | 33 | 29; powerOfTenMultiplier: number; phase?: number }> = {
  activePowerW: { uom: 38, powerOfTenMultiplier: 0 },
  reactivePowerVar: { uom: 63, powerOfTenMultiplier: 0 },
  frequencyHz: { uom: 33, powerOfTenMultiplier: -2 },
  voltageV: { uom: 29, powerOfTenMultiplier: -1, phase: 129 },
};

function server(): MirrorServer {
  const mirrors = new MirrorServer();
  for (const [field, rate] of Object.entries(RATES)) mirrors.postRates.set(DESCRIPTIONS[field as TelemetryMeterField], rate);
  return mirrors;
}

function publisherFor(transport: MirrorServer, read: () => TelemetrySample, now: () => number = () => T0): TelemetryPublisher {
  return new TelemetryPublisher({
    resources: new ResourceClient({ transport, store: new MemorySessionStore() }),
    source: { async read() { return read(); } },
    now,
    staggerInitialRun: false,
  });
}

async function discover(publisher: TelemetryPublisher): Promise<TelemetryProfile> {
  const profiles = await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA]), { registerReadingTypes: true });
  expect(profiles).toHaveLength(1);
  return profiles[0];
}

describe('per-reading-type MirrorUsagePoint registration', () => {
  it('rejects noncanonical identities before deriving either mRID', () => {
    for (const lfdi of ['A'.repeat(40), 'invalid']) {
      expect(() => telemetryReadingIdentity(lfdi, 'activePowerW')).toThrow(CsipDiscoveryError);
    }
  });

  it('recovers a duplicate 204 only after rereading the hidden definition', async () => {
    const transport = server();
    transport.duplicateStatus = 204;
    const first = await discover(publisherFor(transport, () => ({ timestamp: T0 })));
    transport.hiddenFromList.add(first.readingRoutes![0].usagePointMrid);
    const again = await discover(publisherFor(transport, () => ({ timestamp: T0 })));
    expect(transport.registrations().at(-1)?.status).toBe(204);
    expect(again.readingRoutes).toEqual(first.readingRoutes);
  });

  it('refreshes both resources with fixed ETags and requires 204 only for standard status', async () => {
    const transport = server();
    transport.fixedEtag = '"fixed"';
    const resources = new ResourceClient({ transport, store: new MemorySessionStore() });
    const profile = await discover(publisherFor(transport, () => ({ timestamp: T0 })));
    const route = profile.readingRoutes![0];
    expect((await resources.mirrorUsagePoint(route.href)).MirrorMeterReadings).toHaveLength(0);
    await resources.postMirrorMeterReading(route.href, {
      mRID: route.readingMrid, ReadingType: EXPECTED_TYPES[route.field],
      Reading: { timePeriod: { start: T0, duration: 0 }, value: 7 },
    });
    expect((await resources.mirrorUsagePoint(route.href)).MirrorMeterReadings[0].Reading.value).toBe(7);
    const href = profile.derStatusHref!;
    await resources.putDerStatus(href, { readingTime: 1 });
    expect((await resources.derStatus(href)).readingTime).toBe(1);
    transport.updateStatus = 200;
    await expect(resources.putDerStatus(href, { readingTime: 2 }, { encoding: 'standard' }))
      .rejects.toMatchObject({ status: 200 });
    expect((await resources.derStatus(href)).readingTime).toBe(2);
    await expect(resources.putDerStatus(href, { readingTime: 3 })).resolves.toMatchObject({ status: 200 });
    expect((await resources.derStatus(href)).readingTime).toBe(3);
  });

  it('skips source reads between reading deadlines when no standard destination exists', async () => {
    let reads = 0;
    let clock = T0;
    const publisher = publisherFor(server(), () => ({ timestamp: clock, activePowerW: ++reads }), () => clock);
    const profile = await discover(publisher);
    delete profile.derStatusHref;
    profile.intervalSeconds = 1;
    await publisher.runDue([profile]);
    clock++;
    await publisher.runDue([profile]);
    expect(reads).toBe(1);
  });

  it('quarantines readings outside Int48 after scaling', async () => {
    for (const frequencyHz of [2 ** 47 / 100, (-(2 ** 47) - 1) / 100]) {
      const transport = server();
      const publisher = publisherFor(transport, () => ({ timestamp: T0, frequencyHz }));
      const result = await publisher.runDue([await discover(publisher)]);
      expect(result).toMatchObject({ queued: 0, quarantined: 1 });
      expect(transport.updates()).toHaveLength(0);
    }
  });

  it('registers four reading types once, survives rediscovery and reconnect, and publishes each on its own Location', async () => {
    const transport = server();
    let clock = T0;
    let sample: TelemetrySample = {
      timestamp: T0,
      activePowerW: -3_000.4,
      reactivePowerVar: -125,
      frequencyHz: 59.98,
      voltageV: 239.7,
      timestamps: { activePowerW: T0 - 1, voltageV: T0 - 2 },
    };
    const publisher = publisherFor(transport, () => sample, () => clock);

    const first = await discover(publisher);
    expect(transport.updates()).toHaveLength(0);
    const second = await discover(publisher);
    const reconnected = await discover(publisherFor(transport, () => sample, () => clock));
    expect(second).toEqual(first);
    expect(reconnected).toEqual(first);

    const registrations = transport.registrations();
    expect(registrations.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
    expect(registrations[0].body).toContain('<roleFlags>0049</roleFlags>\n  <serviceCategoryKind>0</serviceCategoryKind>\n  <status>1</status>');
    expect(registrations[0].body).toContain('<dataQualifier>12</dataQualifier>\n      <powerOfTenMultiplier>0</powerOfTenMultiplier>\n      <uom>38</uom>');
    const locations = first.readingRoutes!.map(({ href }) => href);
    expect(new Set(locations).size).toBe(4);
    expect(locations.every((href) => href.startsWith('https://partner.example/graph/mups/'))).toBe(true);
    expect(first.standardMupHref).toBeUndefined();
    expect(first.derStatusHref).toBe('/posting/alpha/status');
    expect(first.readingRoutes!.map(({ field, intervalSeconds }) => [field, intervalSeconds])).toEqual(
      Object.entries(RATES),
    );
    // Only the eligible identity is registered or written.
    expect(transport.requests.some(({ body }) => body?.includes(DEVICE_BETA))).toBe(false);
    expect(transport.requests.some(({ href }) => href.includes('beta'))).toBe(false);

    const sent = await publisher.runDue([first]);
    expect(sent).toMatchObject({ sent: 4, quarantined: 0, retryableFailures: 0 });
    expect(transport.updates().map(({ status }) => status)).toEqual([204, 204, 204, 204]);
    expect(transport.updates()[0].body).toContain('<duration>0</duration>\n      <start>');
    expect(transport.updates()[0].body!.indexOf('<Reading>')).toBeLessThan(transport.updates()[0].body!.indexOf('<ReadingType>'));

    const resources = new ResourceClient({ transport, store: new MemorySessionStore() });
    const raw: Record<TelemetryMeterField, number> = { activePowerW: -3_000, reactivePowerVar: -125, frequencyHz: 5_998, voltageV: 2_397 };
    const times: Record<TelemetryMeterField, number> = { activePowerW: T0 - 1, reactivePowerVar: T0, frequencyHz: T0, voltageV: T0 - 2 };
    const decoded: Record<TelemetryMeterField, number> = { activePowerW: -3_000, reactivePowerVar: -125, frequencyHz: 59.98, voltageV: 239.7 };
    for (const route of first.readingRoutes!) {
      const identity = telemetryReadingIdentity(DEVICE_ALPHA, route.field);
      expect(route).toMatchObject(identity);
      expect(identity.usagePointMrid).toMatch(/^[0-9A-F]{32}$/);
      const usagePoint = await resources.mirrorUsagePoint(route.href);
      expect(usagePoint).toMatchObject({
        mRID: identity.usagePointMrid,
        roleFlags: '0049',
        serviceCategoryKind: 0,
        status: 1,
        deviceLFDI: DEVICE_ALPHA,
        postRate: RATES[route.field],
      });
      expect(usagePoint.MirrorMeterReadingDefinitions).toBeUndefined();
      expect(usagePoint.MirrorMeterReadings).toHaveLength(1);
      const [reading] = usagePoint.MirrorMeterReadings;
      expect(reading.mRID).toBe(identity.readingMrid);
      expect(reading.ReadingType).toMatchObject(EXPECTED_TYPES[route.field]);
      expect(reading.Reading.value).toBe(raw[route.field]);
      expect(Number.isInteger(reading.Reading.value)).toBe(true);
      expect(reading.Reading.value * 10 ** reading.ReadingType.powerOfTenMultiplier!).toBeCloseTo(decoded[route.field], 6);
      expect(reading.Reading.timePeriod.start).toBe(times[route.field]);
    }

    const postsFor = (field: TelemetryMeterField): number => {
      const href = new URL(first.readingRoutes!.find((route) => route.field === field)!.href).pathname;
      return transport.updates().filter((request) => request.href === href).length;
    };
    const advance = async (seconds: number): Promise<void> => {
      clock += seconds;
      sample = { ...sample, timestamp: clock, timestamps: {} };
      await publisher.runDue([first]);
    };
    await advance(29);
    expect(transport.updates()).toHaveLength(4);
    await advance(1);
    expect([postsFor('activePowerW'), postsFor('reactivePowerVar'), postsFor('frequencyHz'), postsFor('voltageV')]).toEqual([1, 1, 1, 2]);
    await advance(30);
    expect([postsFor('activePowerW'), postsFor('reactivePowerVar'), postsFor('frequencyHz'), postsFor('voltageV')]).toEqual([2, 1, 2, 3]);

    // Unknown is never sent as zero: only the removed field's reading stops.
    const reactiveHref = new URL(first.readingRoutes!.find((route) => route.field === 'reactivePowerVar')!.href).pathname;
    const reactiveBefore = transport.mirrorAt(reactiveHref)!.latest.get(telemetryReadingIdentity(DEVICE_ALPHA, 'reactivePowerVar').readingMrid);
    sample = { timestamp: clock, activePowerW: 10, frequencyHz: 60, voltageV: 240 };
    await advance(60);
    expect([postsFor('activePowerW'), postsFor('reactivePowerVar'), postsFor('frequencyHz'), postsFor('voltageV')]).toEqual([3, 1, 3, 4]);
    expect(transport.mirrorAt(reactiveHref)!.latest.get(reactiveBefore!.mRID)).toEqual(reactiveBefore);
    expect(transport.updates().every(({ status }) => status === 204)).toBe(true);
    expect(transport.registrations()).toHaveLength(4);
    expect(transport.requests.some(({ body }) => body?.includes(DEVICE_BETA))).toBe(false);
  });

  it('leaves pre-provisioned standard and extension usage points in place and keeps the extension lane', async () => {
    const transport = server();
    transport.provisioned.push(
      provisionedUsagePoint('/provisioned/alpha/standard', 'MUP-ALPHA', DEVICE_ALPHA),
      provisionedUsagePoint('/provisioned/alpha/extensions', 'fortress:alpha', DEVICE_ALPHA, 600),
      provisionedUsagePoint('/provisioned/beta/standard', 'MUP-BETA', DEVICE_BETA),
    );
    const publisher = publisherFor(transport, () => ({
      timestamp: T0,
      activePowerW: 5,
      extensions: [{ mRID: 'fortress:soh', value: 98, uom: 0 }],
    }));

    const legacy = await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA]));
    expect(legacy[0]).toMatchObject({ standardMupHref: '/provisioned/alpha/standard', extensionMupHref: '/provisioned/alpha/extensions' });
    expect(transport.registrations()).toHaveLength(0);

    const profile = await discover(publisher);
    expect(profile.standardMupHref).toBeUndefined();
    expect(profile).toMatchObject({ extensionMupHref: '/provisioned/alpha/extensions', extensionIntervalSeconds: 600 });
    expect(profile.readingRoutes).toHaveLength(4);
    expect(await publisher.publish(profile)).toMatchObject({ sent: 2, quarantined: 0 });
    const posts = transport.requests.filter(({ method }) => method === 'POST').map(({ href }) => href);
    expect(posts.filter((href) => href !== '/graph/mups').sort()).toEqual([
      '/provisioned/alpha/extensions',
      new URL(profile.readingRoutes![0].href).pathname,
    ].sort());
    expect(transport.requests.some(({ href }) => href.includes('/provisioned/alpha/standard') || href.includes('beta'))).toBe(false);

    // Legacy discovery still selects the single pre-provisioned standard route next to registered ones.
    expect((await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA])))[0].standardMupHref).toBe('/provisioned/alpha/standard');
  });

  it('looks up existing definitions after a lost response, a conflict, or an incomplete registration before creating more', async () => {
    const transport = server();
    transport.registrationFaults.push('lose-after-create', 'conflict');
    const missing = telemetryReadingIdentity(DEVICE_ALPHA, 'reactivePowerVar').usagePointMrid;
    const publisher = publisherFor(transport, () => ({ timestamp: T0 }));
    await expect(discover(publisher)).rejects.toThrow(/409/);
    expect(transport.registrations()).toHaveLength(4);
    expect(transport.mirrors).toHaveLength(3);

    // A fresh publisher creates only the missing definition; the lost response was looked up, not repeated.
    const profile = await discover(publisherFor(transport, () => ({ timestamp: T0 })));
    expect(transport.registrations()).toHaveLength(5);
    expect(transport.mirrors).toHaveLength(4);
    expect(new Set(profile.readingRoutes!.map(({ href }) => href)).size).toBe(4);
    expect(transport.registrations().at(-1)!.body).toContain(missing);

    // A conflict for a definition that exists but was missing from the first inventory read resolves
    // through the reread inventory instead of creating anything else.
    const conflicted = server();
    const first = await discover(publisherFor(conflicted, () => ({ timestamp: T0 })));
    conflicted.hiddenFromList.add(first.readingRoutes![1].usagePointMrid);
    const again = await discover(publisherFor(conflicted, () => ({ timestamp: T0 })));
    expect(conflicted.registrations().map(({ status }) => status)).toEqual([201, 201, 201, 201, undefined]);
    expect(conflicted.mirrors).toHaveLength(4);
    expect(again.readingRoutes).toEqual(first.readingRoutes);
  });

  it('registers only the definitions still missing after a partial failure', async () => {
    const transport = server();
    transport.registrationFaults.push('lose-after-create', 'fail-before-create');
    await expect(discover(publisherFor(transport, () => ({ timestamp: T0 })))).rejects.toThrow(/503/);
    expect(transport.mirrors.map(({ usagePoint }) => usagePoint.description))
      .toEqual(['Active power', 'Frequency', 'Phase A-to-neutral voltage']);

    await discover(publisherFor(transport, () => ({ timestamp: T0 })));
    expect(transport.registrations().slice(4).map(({ body }) => /<description>([^<]+)<\/description>/.exec(body!)![1]))
      .toEqual(['Reactive power']);
    expect(transport.mirrors).toHaveLength(4);
  });

  it('fails on a definitive rejection without masking it by lookup', async () => {
    const transport = server();
    transport.registrationFaults.push('reject');
    await expect(discover(publisherFor(transport, () => ({ timestamp: T0 })))).rejects.toThrow(/400/);
    expect(transport.registrations()).toHaveLength(1);
    expect(transport.mirrors).toHaveLength(0);
  });

  it('rejects unusable Locations and accepts a relative Location resolved against the request', async () => {
    for (const fault of ['no-location', 'cross-origin'] as const) {
      const transport = server();
      transport.registrationFaults.push(fault);
      await expect(discover(publisherFor(transport, () => ({ timestamp: T0 })))).rejects.toThrow(
        fault === 'no-location' ? /no Location/ : /cross-origin/,
      );
    }
    const transport = server();
    transport.registrationFaults.push('relative');
    const profile = await discover(publisherFor(transport, () => ({ timestamp: T0 })));
    expect(profile.readingRoutes![0].href).toBe('https://partner.example/graph/mups/1');
  });

  it('drops cached inventory pages after a registration so the reread sees the new definitions', async () => {
    const transport = server();
    transport.fixedEtag = '"unchanging"';
    const publisher = publisherFor(transport, () => ({ timestamp: T0 }));
    const profile = await discover(publisher);
    expect(profile.readingRoutes).toHaveLength(4);
    const listReads = transport.requests.filter(({ method, href }) => method === 'GET' && href === '/graph/mups');
    expect(listReads).toHaveLength(2);
  });

  it('rejects a Location that differs from the server inventory', async () => {
    const transport = server();
    const original = transport.request.bind(transport);
    transport.request = async (method, href, options) => {
      const response = await original(method, href, options);
      return method === 'POST' && response.status === 201 ? { ...response, headers: { location: '/graph/mups/999' } } : response;
    };
    await expect(discover(publisherFor(transport, () => ({ timestamp: T0 })))).rejects.toThrow(/does not match the server inventory/);
  });

  it('rejects conflicting identities, duplicate routes, and reused Locations', async () => {
    const existing = async (mutate: (transport: MirrorServer) => void): Promise<unknown> => {
      const transport = server();
      await discover(publisherFor(transport, () => ({ timestamp: T0 })));
      mutate(transport);
      return discover(publisherFor(transport, () => ({ timestamp: T0 })));
    };
    await expect(existing((transport) => {
      transport.mirrors[0].usagePoint.MirrorMeterReadingDefinitions![0].ReadingType.powerOfTenMultiplier = 3;
    })).rejects.toThrow(/expected reading definition/);
    await expect(existing((transport) => {
      transport.mirrors[3].usagePoint.MirrorMeterReadingDefinitions![0].ReadingType.phase = 0;
    })).rejects.toThrow(/expected reading definition/);
    await expect(existing((transport) => {
      transport.mirrors[0].usagePoint.MirrorMeterReadingDefinitions![0].mRID = 'ABCDEF';
    })).rejects.toThrow(/expected reading definition/);
    await expect(existing((transport) => {
      transport.mirrors[0].usagePoint.deviceLFDI = DEVICE_BETA;
    })).rejects.toThrow(/another device/);
    await expect(existing((transport) => {
      transport.mirrors.push({ ...transport.mirrors[0], href: '/graph/mups/77' });
    })).rejects.toThrow(/ambiguous/);
    await expect(existing((transport) => {
      transport.mirrors[1].href = transport.mirrors[0].href;
    })).rejects.toThrow(/reused/);
    await expect(existing((transport) => {
      transport.provisioned.push(provisionedUsagePoint(transport.mirrors[2].href, 'fortress:other', DEVICE_BETA));
    })).rejects.toThrow(/reused by another MirrorUsagePoint/);
  });

  it.each([4, 5, 6])('rejects maxQueue %i before routed discovery or publication', async (maxQueue) => {
    const transport = server();
    const profile = await discover(publisherFor(server(), () => ({ timestamp: T0 })));
    let reads = 0;
    const publisher = new TelemetryPublisher({
      resources: new ResourceClient({ transport, store: new MemorySessionStore() }),
      source: { async read() { reads++; return { timestamp: T0 }; } },
      maxQueue,
      staggerInitialRun: false,
    });
    const legacy = { lFDI: DEVICE_BETA, intervalSeconds: 300, rateClamped: false, derStatusHref: profile.derStatusHref };
    await expect(discover(publisher)).rejects.toThrow(/maxQueue.*7/);
    await expect(publisher.runDue([legacy, profile])).rejects.toThrow(CsipDiscoveryError);
    await expect(publisher.publish(profile)).rejects.toThrow(CsipDiscoveryError);
    expect(transport.requests).toHaveLength(0);
    expect(reads).toBe(0);
    await publisher.runDue([legacy]);
    expect(reads).toBe(1);
  });

  it.each(['publish', 'runDue'] as const)('drops a pending reading when %s sees its Location reassigned', async (method) => {
    const transport = server();
    const publisher = publisherFor(transport, () => ({ timestamp: T0, activePowerW: 1 }));
    const alpha = await discover(publisher);
    const original = transport.post.bind(transport);
    transport.post = async (href) => { throw new CsipRetryableServerError('POST', href, 503, 'unavailable'); };
    expect(await publisher.publish(alpha)).toMatchObject({ retryableFailures: 1 });
    transport.post = original;
    const [beta] = await publisher.discover('/graph/capability', new Set([DEVICE_BETA]), { registerReadingTypes: true });
    const old = transport.mirrorAt(new URL(alpha.readingRoutes![0].href).pathname)!;
    const replacement = transport.mirrorAt(new URL(beta.readingRoutes![0].href).pathname)!;
    transport.mirrors.splice(transport.mirrors.indexOf(old), 1);
    replacement.href = old.href;
    const [moved] = await publisher.discover('/graph/capability', new Set([DEVICE_BETA]), { registerReadingTypes: true });
    const options = { eligibleLFDIs: new Set([DEVICE_ALPHA, DEVICE_BETA]) };
    const result = method === 'publish' ? await publisher.publish(moved, options) : await publisher.runDue([moved], options);
    expect(result).toMatchObject({ sent: 1, quarantined: 0 });
    expect(transport.updates()).toHaveLength(1);
    expect(transport.updates()[0].body).toContain(moved.readingRoutes![0].readingMrid);
    expect(publisher.diagnostics().pending).toBe(0);
  });

  it.each(['publish', 'runDue'] as const)('sends a completed sample once at a relocated Location via %s', async (method) => {
    const transport = server();
    const publisher = publisherFor(transport, () => ({ timestamp: T0, activePowerW: 1 }));
    const profile = await discover(publisher);
    expect(await publisher.publish(profile)).toMatchObject({ sent: 1 });
    const mirror = transport.mirrorAt(new URL(profile.readingRoutes![0].href).pathname)!;
    mirror.href += '-moved';
    const moved = await discover(publisher);
    const result = method === 'publish' ? await publisher.publish(moved) : await publisher.runDue([moved]);
    expect(result).toMatchObject({ queued: 1, sent: 1 });
    expect(await publisher.publish(moved)).toMatchObject({ queued: 0, sent: 0 });
    expect(transport.updates().map(({ href }) => href)).toEqual([new URL(profile.readingRoutes![0].href).pathname, mirror.href]);
  });

  it('frees pending capacity before publishing the same sample to relocated routes', async () => {
    const transport = server();
    const publisher = new TelemetryPublisher({
      resources: new ResourceClient({ transport, store: new MemorySessionStore() }),
      source: { async read() { return { timestamp: T0, activePowerW: 1, reactivePowerVar: 2, frequencyHz: 60, voltageV: 240 }; } },
      maxQueue: 7,
    });
    const profile = await discover(publisher);
    const original = transport.post.bind(transport);
    transport.post = async (href) => { throw new CsipRetryableServerError('POST', href, 503, 'unavailable'); };
    expect(await publisher.publish(profile)).toMatchObject({ retryableFailures: 4 });
    transport.post = original;
    for (const mirror of transport.mirrors) mirror.href += '-moved';
    const moved = await discover(publisher);
    expect(await publisher.publish(moved)).toMatchObject({ queued: 4, sent: 4, backpressured: 0 });
    expect(transport.updates().map(({ href }) => href).sort()).toEqual(transport.mirrors.map(({ href }) => href).sort());
    expect(publisher.diagnostics().pending).toBe(0);
  });

  it('requires 204 on reading updates and drops queued readings for obsolete routes', async () => {
    const transport = server();
    let clock = T0;
    const publisher = publisherFor(transport, () => ({ timestamp: clock, activePowerW: 1 }), () => clock);
    const profile = await discover(publisher);

    transport.updateStatus = 201;
    const result = await publisher.publish(profile);
    expect(result).toMatchObject({ sent: 0, quarantined: 1 });
    expect(publisher.diagnostics().quarantine.at(-1)?.reason).toMatch(/returned 201, not 204/);

    transport.updateStatus = 204;
    const original = transport.request.bind(transport);
    let failUpdates = true;
    transport.request = (method, href, options) => failUpdates && method === 'POST' && href.includes('/graph/mups/')
      ? Promise.reject(new CsipRetryableServerError(method, href, 503, 'unavailable'))
      : original(method, href, options);
    clock += 1;
    expect(await publisher.publish(profile)).toMatchObject({ retryableFailures: 1 });
    expect(publisher.diagnostics().pending).toBe(1);
    failUpdates = false;
    transport.request = original;
    const before = transport.updates().length;
    const moved: TelemetryProfile = {
      ...profile,
      readingRoutes: profile.readingRoutes!.map((route) => ({ ...route, href: `${route.href}-moved` })),
    };
    await publisher.runDue([moved]);
    const after = transport.updates().slice(before).map(({ href }) => href);
    expect(after).toEqual([new URL(moved.readingRoutes![0].href).pathname]);
    expect(publisher.diagnostics().pending).toBe(0);
  });
});

it.each(['status', 'cross-origin', 'empty', 'capability', 'refused', 'device', 'provisioned'])(
  'isolates a telemetry link failure on the %s path', async fault => {
    const transport = server();
    const bad = 'https://other.example/status';
    transport.provisioned.push(
      provisionedUsagePoint(fault === 'provisioned' ? bad : '/a', 'first', DEVICE_ALPHA),
      provisionedUsagePoint('/b', 'second', DEVICE_BETA),
    );
    const request = transport.request.bind(transport);
    transport.request = async (method, href, options) => {
      const result = await request(method, href, options);
      if (href.includes('/graph/devices') && fault === 'device') {
        result.body = result.body.replace('/graph/ders/alpha', '/bad%xy');
      }
      if (href.includes('/graph/ders/alpha')) {
        if (fault === 'refused') return { ...result, status: 403 };
        if (fault === 'capability') result.body = result.body.replace('DERStatusLink', 'DERCapabilityLink');
        const link = fault === 'empty' ? '' : fault === 'cross-origin' ? bad : '/bad%xy';
        if (fault !== 'provisioned') result.body = result.body.replace('/posting/alpha/status', link);
      }
      return result;
    };
    const publisher = publisherFor(transport, () => ({ timestamp: T0 }));
    const profiles = await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA, DEVICE_BETA]));
    expect(profiles.map(p => p.lFDI)).toEqual([DEVICE_BETA]);
    expect(publisher.diagnostics().quarantine).toEqual([{ lFDI: DEVICE_ALPHA, reason: expect.any(String) }]);
  },
);

it.each(['registration', 'inventory'])('isolates a reading route link failure during %s', async fault => {
  const transport = server();
  const publisher = publisherFor(transport, () => ({ timestamp: T0 }));
  if (fault === 'registration') transport.registrationFaults.push('cross-origin');
  else {
    await discover(publisher);
    transport.mirrors[0].href = 'https://other.example/reading';
  }
  const profiles = await publisher.discover('/graph/capability', new Set([DEVICE_ALPHA, DEVICE_BETA]), {
    registerReadingTypes: true,
  });
  expect(profiles.map(p => p.lFDI)).toEqual([DEVICE_BETA]);
  expect(profiles[0].readingRoutes).toHaveLength(4);
  expect(publisher.diagnostics().quarantine).toMatchObject([{ lFDI: DEVICE_ALPHA }]);
});

it('reports a server failure that leaves no usable device', async () => {
  const transport = server();
  transport.provisioned.push(
    provisionedUsagePoint('/a', 'first', DEVICE_ALPHA),
    provisionedUsagePoint('/b', 'second', DEVICE_BETA),
  );
  const request = transport.request.bind(transport);
  transport.request = async (method, href, options) => {
    if (href.includes('/graph/ders/')) throw new CsipRetryableServerError(method, href, 503, 'unavailable');
    return request(method, href, options);
  };
  const publisher = publisherFor(transport, () => ({ timestamp: T0 }));
  await expect(publisher.discover('/graph/capability', new Set([DEVICE_ALPHA, DEVICE_BETA])))
    .rejects.toMatchObject({ status: 503 });
});

it.each([false, true])('gives a registration Location used twice to nobody but its listed owner (listed %s)', async listed => {
  const transport = server();
  const request = transport.request.bind(transport);
  const shared = new Map<string, string>();
  transport.request = async (method, href, options) => {
    const result = await request(method, href, options);
    const location = Object.keys(result.headers).find(name => name.toLowerCase() === 'location');
    if (method === 'POST' && location) {
      const mirror = transport.mirrors.at(-1)!;
      const field = mirror.usagePoint.description!;
      if (field === DESCRIPTIONS.activePowerW) {
        const first = shared.get(field) ?? mirror.href;
        shared.set(field, first);
        result.headers = { ...result.headers, [location]: first };
      }
    }
    if (method === 'GET' && result.body.includes('<MirrorUsagePointList')) {
      for (const mirror of transport.mirrors.filter(m => m.usagePoint.description === DESCRIPTIONS.activePowerW)) {
        if (listed && mirror.href === shared.get(DESCRIPTIONS.activePowerW)) continue;
        result.body = result.body.replace(` href="${mirror.href}"`, '');
      }
    }
    return result;
  };
  const publisher = publisherFor(transport, () => ({ timestamp: T0 }));
  const found = publisher.discover('/graph/capability', new Set([DEVICE_ALPHA, DEVICE_BETA]), { registerReadingTypes: true });
  if (!listed) await expect(found).rejects.toThrow(/reused/);
  else {
    const [owner, ...others] = await found;
    expect(others).toEqual([]);
    expect(owner.lFDI).toBe(transport.mirrors.find(m => m.href === shared.get(DESCRIPTIONS.activePowerW))!.usagePoint.deviceLFDI);
    expect(publisher.diagnostics().quarantine).toEqual([{ lFDI: expect.any(String), reason: expect.stringMatching(/reused/) }]);
  }
});
