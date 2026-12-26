import { describe, expect, it } from 'vitest';
import { runAdminCommand } from '../../../scripts/server-admin.js';
import { PartnerDomain } from '../src/partner-domain.js';
import { MemoryPartnerPersistence } from '../src/persistence/memory.js';

const AGGREGATOR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEVICE = '1111111111111111111111111111111111111111';

describe('server-admin command layer', () => {
  it('keeps recovery separate from intentional removal when no orphaned controls remain', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence() });
    await domain.createConnection('test', AGGREGATOR);
    const program = await domain.createProgram('test', 'grid', 'AA00');
    const run = (action: string) => runAdminCommand(domain, [
      'program', action, '--connection', 'test', '--program', 'grid',
    ], () => {});
    await run('recover');
    expect(await domain.programs('test')).toEqual([program]);
    await run('remove');
    await run('recover');
    expect(await domain.programs('test')).toEqual([]);
  });

  it('rotates an existing connection to a replacement certificate identity', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence(), now: () => 1_000 });
    await domain.createConnection('partner-a', AGGREGATOR);
    const replacement = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const output: unknown[] = [];

    await runAdminCommand(domain, [
      'connection', 'rotate', '--connection', 'partner-a', '--aggregator-lfdi', replacement,
    ], (value) => output.push(value));

    expect(output).toEqual([{ connectionId: 'partner-a', authorized: true, rotated: true }]);
    expect((await domain.connection('partner-a'))?.aggregatorLfdi).toBe(replacement);
    expect((await domain.persistence().findConnectionByAggregatorLfdi(AGGREGATOR))?.connectionId).toBe('partner-a');
    await runAdminCommand(domain, [
      'connection', 'revoke', '--connection', 'partner-a', '--aggregator-lfdi', AGGREGATOR,
    ], (value) => output.push(value));
    expect(await domain.persistence().findConnectionByAggregatorLfdi(AGGREGATOR)).toBeUndefined();
  });

  it('assigns by opaque device token and publishes only bounded controls without an HTTP admin route', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence(), now: () => 1_000 });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.createProgram('partner-a', 'dispatch', 'remote-program');
    const { device } = await domain.registerDevice('partner-a', DEVICE);
    const output: unknown[] = [];

    await runAdminCommand(domain, [
      'assignment', 'move', '--connection', 'partner-a', '--program', 'dispatch', '--device-token', device.token,
    ], (value) => output.push(value));
    await runAdminCommand(domain, [
      'control', 'publish', '--connection', 'partner-a', '--program', 'dispatch', '--mrid', 'bounded-control',
      '--start', '1000', '--duration', '300', '--fixed-w', '-3000',
    ], (value) => output.push(value));

    expect(output[0]).toEqual(expect.objectContaining({ deviceToken: device.token, assigned: true }));
    expect(JSON.stringify(output)).not.toContain(DEVICE);
    expect(await domain.controls('partner-a')).toEqual([expect.objectContaining({ mRID: 'bounded-control', opModFixedW: -3_000 })]);
  });

  it('requires a fixed power percentage before publishing and accepts explicit zero', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence() });
    await domain.createConnection('test', AGGREGATOR);
    await domain.createProgram('test', 'grid', 'AA00');
    const publish = (value: string) => runAdminCommand(domain, [
      'control', 'publish', '--connection', 'test', '--program', 'grid', '--mrid', 'zero', '--fixed-w', value,
    ], () => {});
    for (const blank of ['', '  ', '\t']) {
      await expect(publish(blank)).rejects.toThrow(/fixed-w/);
      expect(await domain.controls('test')).toEqual([]);
    }
    await publish('0');
    expect(await domain.controls('test')).toMatchObject([{ mRID: 'zero', opModFixedW: 0 }]);
  });

  it('accepts scientific notation for primacy, timing and fixed power percentages', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence() });
    await domain.createConnection('test', AGGREGATOR);
    const scope = ['--connection', 'test', '--program', 'grid'];
    await runAdminCommand(domain, ['program', 'create', ...scope, '--mrid', 'AA00', '--primacy', '1e1'], () => {});
    await runAdminCommand(domain, [
      'control', 'publish', ...scope, '--mrid', 'legacy', '--start', '1e3', '--duration', '3e2', '--fixed-w', '-3e3',
    ], () => {});
    expect(await domain.programs('test')).toMatchObject([{ primacy: 10 }]);
    expect(await domain.controls('test')).toMatchObject([{ start: 1000, duration: 300, opModFixedW: -3000 }]);
  });

  it('rejects unbounded control duration and power', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence(), now: () => 1_000 });
    await domain.createConnection('partner-a', AGGREGATOR);
    await domain.createProgram('partner-a', 'dispatch', 'remote-program');
    await expect(runAdminCommand(domain, [
      'control', 'publish', '--connection', 'partner-a', '--program', 'dispatch', '--mrid', 'too-long',
      '--duration', '901', '--fixed-w', '-3000',
    ])).rejects.toThrow(/duration/i);
    await expect(runAdminCommand(domain, [
      'control', 'publish', '--connection', 'partner-a', '--program', 'dispatch', '--mrid', 'too-large',
      '--duration', '300', '--fixed-w', '-10001',
    ])).rejects.toThrow(/-10000\.\.10000/i);
  });

  it('prints help and rejects mixed, unsupported or malformed settings before writing', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence() });
    await domain.createConnection('test', AGGREGATOR);
    await domain.createProgram('test', 'grid', 'AA00');
    const help: unknown[] = [];
    await runAdminCommand(domain, ['--help'], value => help.push(value));
    for (const flag of ['--volt-var', '--fixed-pf', '--volt-watt', 'control cancel', 'default withdraw']) {
      expect(help[0]).toContain(flag);
    }
    const publish = (resource: string, ...flags: string[]) => runAdminCommand(domain, [
      resource, 'publish', '--connection', 'test', '--program', 'grid', '--mrid', 'AA01', ...flags,
    ]);
    const pf = { displacement: 950, multiplier: -3, excitation: false };
    await expect(publish('control')).rejects.toThrow(/exactly one/);
    await expect(publish('control', '--fixed-w', '0', '--fixed-pf', JSON.stringify(pf))).rejects.toThrow(/exactly one/);
    await expect(publish('default', '--fixed-w', '0')).rejects.toThrow(/unexpected option/);
    await expect(publish('default', '--fixed-pf', '{')).rejects.toThrow(/JSON/);
    await expect(publish('default', '--fixed-pf', JSON.stringify({ ...pf, excitation: 'false' }))).rejects.toThrow(/excitation/);
    await expect(publish('control', '--fixed-pf', JSON.stringify({ ...pf, multiplier: -2 }))).rejects.toThrow(/displacement/);
    const point = { xvalue: 100, yvalue: 10 };
    const curve = { mRID: 'BB01', xMultiplier: 0, yMultiplier: 0, yRefType: 1, CurveData: [point] };
    const invalid = (changes: object) => publish('default', '--volt-watt', JSON.stringify({ ...curve, ...changes }));
    await expect(invalid({ href: '/external' })).rejects.toThrow(/href/);
    await expect(invalid({ curveType: 11 })).rejects.toThrow(/curveType/);
    await expect(invalid({ yRefType: 2 })).rejects.toThrow(/yRefType/);
    await expect(invalid({ xMultiplier: -10 })).rejects.toThrow(/xMultiplier/);
    await expect(invalid({ CurveData: [] })).rejects.toThrow(/CurveData/);
    await expect(invalid({ CurveData: Array.from({ length: 11 }, (_, xvalue) => ({ xvalue, yvalue: 0 })) })).rejects.toThrow(/CurveData/);
    await expect(invalid({ openLoopTms: 65536 })).rejects.toThrow(/openLoopTms/);
    await expect(invalid({ autonomousVRefEnable: false })).rejects.toThrow(/autonomousVRefEnable/);
    await expect(invalid({ yMultiplier: -1, CurveData: [{ ...point, yvalue: 1001 }] })).rejects.toThrow(/yvalue/);
    await expect(publish('default', '--volt-var', JSON.stringify({ ...curve, autonomousVRefEnable: true })))
      .rejects.toThrow(/autonomousVRefTimeConstant/);
    await expect(invalid({ CurveData: [point, point] })).rejects.toThrow(/increase/);
    await expect(invalid({ CurveData: [{ ...point, yvalue: -1 }] })).rejects.toThrow(/yvalue/);
    await expect(domain.publishControl({
      connectionId: 'test', programId: 'grid', mRID: 'AA01', start: 100, duration: 60,
      opModFixedW: 0, opModVoltVar: curve,
    })).rejects.toThrow(/exactly one/);
    expect(await domain.controls('test')).toEqual([]);
    expect((await domain.programs('test'))[0].defaultControl).toBeUndefined();
  });

  it('rejects controls and primacy values outside the Fortress interoperability profile', async () => {
    const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence(), now: () => 1_000 });
    await domain.createConnection('partner-a', AGGREGATOR);
    await expect(domain.createProgram('partner-a', 'invalid', 'invalid-program', 256)).rejects.toThrow(/0 and 255/i);
    await domain.createProgram('partner-a', 'dispatch', 'remote-program');

    await expect(runAdminCommand(domain, [
      'control', 'publish', '--connection', 'partner-a', '--program', 'dispatch', '--mrid', 'unsupported',
      '--fixed-w', '-1000', '--connect', 'false',
    ])).rejects.toThrow(/unexpected option --connect/i);
    await expect(domain.publishControl({
      connectionId: 'partner-a',
      programId: 'dispatch',
      mRID: 'bad-response-flags',
      start: 1_000,
      duration: 300,
      opModFixedW: -1_000,
      responseRequired: '80',
    })).rejects.toThrow(/responseRequired/i);
  });
});

it('accepts full-scale fixed power in both directions and rejects fractions', async () => {
  const domain = new PartnerDomain({ persistence: new MemoryPartnerPersistence(), now: () => 100 });
  await domain.createConnection('test', AGGREGATOR);
  await domain.createProgram('test', 'grid', 'AA00');
  const publish = (opModFixedW: number) => domain.publishControl({
    connectionId: 'test', programId: 'grid', mRID: 'event' + opModFixedW, start: 100, duration: 60, opModFixedW,
  });
  for (const value of [-10000, 10000]) expect((await publish(value)).opModFixedW).toBe(value);
  await expect(publish(0.5)).rejects.toThrow(/integer/);
});
