import request from 'supertest';
import { serializeDERCapability } from '@fortress-csip/protocol';
import { makePartnerApp } from '../src/partner-app.js';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoPartnerPersistence } from '../src/persistence/dynamodb.js';
import { createMemoryPersistenceState, MemoryPartnerPersistence } from '../src/persistence/memory.js';
import type { PartnerPersistence } from '../src/persistence/port.js';
import { PartnerDomain, opaqueToken } from '../src/partner-domain.js';

const AGGREGATOR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEVICE_ALPHA = '1111111111111111111111111111111111111111';
const DEVICE_BETA = '2222222222222222222222222222222222222222';

type PersistencePair = { first: PartnerPersistence; restart: () => PartnerPersistence };

function memoryPair(now: () => number): PersistencePair {
  const state = createMemoryPersistenceState();
  return {
    first: new MemoryPartnerPersistence({ state, now }),
    restart: () => new MemoryPartnerPersistence({ state, now }),
  };
}

function dynamoPair(now: () => number): PersistencePair {
  const client = new FakeDocumentClient();
  return {
    first: new DynamoPartnerPersistence({ client: client as unknown as DynamoDBDocumentClient, tableName: 'partner-state', now }),
    restart: () => new DynamoPartnerPersistence({ client: client as unknown as DynamoDBDocumentClient, tableName: 'partner-state', now }),
  };
}

for (const [name, factory] of [
  ['memory', memoryPair],
  ['dynamodb', dynamoPair],
] as const) {
  describe(`${name} partner persistence contract`, () => {
    it.each([
      ['capability', '<?xml version="1.0" encoding="UTF-8"?><DERCapability xmlns="urn:ieee:std:2030.5:ns"><modesSupported>018000A0</modesSupported><rtgMaxChargeRateW><multiplier>0</multiplier><value>12000</value></rtgMaxChargeRateW><rtgMaxDischargeRateW><multiplier>0</multiplier><value>12000</value></rtgMaxDischargeRateW><rtgMaxVA><multiplier>0</multiplier><value>12000</value></rtgMaxVA><rtgMaxW><multiplier>0</multiplier><value>12000</value></rtgMaxW><rtgMaxWh><multiplier>1</multiplier><value>8601</value></rtgMaxWh><rtgMinPFOverExcited><displacement>800</displacement><multiplier>-3</multiplier></rtgMinPFOverExcited><rtgMinPFUnderExcited><displacement>-800</displacement><multiplier>-3</multiplier></rtgMinPFUnderExcited><type>83</type></DERCapability>'],
      ['settings', '<?xml version="1.0" encoding="UTF-8"?><DERSettings xmlns="urn:ieee:std:2030.5:ns"><setGradW>10000</setGradW><setMaxW><multiplier>0</multiplier><value>9600</value></setMaxW><setSoftGradW>167</setSoftGradW><updatedTime>1800000000</updatedTime></DERSettings>'],
      ['availability', '<?xml version="1.0" encoding="UTF-8"?><DERAvailability xmlns="urn:ieee:std:2030.5:ns"><availabilityDuration>0</availabilityDuration><readingTime>1800000000</readingTime><reservePercent>0</reservePercent><statWAvail><multiplier>0</multiplier><value>0</value></statWAvail></DERAvailability>'],
    ])('round-trips the IEEE 2030.5-2018 %s document', async (path, xml) => {
      const { app, domain } = makePartnerApp({ persistence: factory(() => 100).first, resolveConnection: () => 'a' });
      await domain.createConnection('a', AGGREGATOR);
      const { device } = await domain.registerDevice('a', DEVICE_ALPHA);
      const href = `/sep2/r/${device.token}/${path}`;
      await request(app).put(href).type('application/sep+xml').send(xml).expect(204);
      await request(app).get(href).expect(200, xml);
    });

    const power = '<multiplier>-1</multiplier><value>-32768</value>';
    const rating = '<multiplier>0</multiplier><value>65535</value>';
    it.each([
      ['capability', 'DERCapability', 'rtgMaxW', '<modesSupported>00FF</modesSupported>',
        '<rtgMaxVA>' + rating + '</rtgMaxVA>', '<rtgMaxWh>' + rating + '</rtgMaxWh><type>1</type>'],
      ['settings', 'DERSettings', 'setMaxW', '<setGradW>10</setGradW>',
        '<setMaxVar>' + power + '</setMaxVar>', '<updatedTime>2</updatedTime>'],
      ['availability', 'DERAvailability', 'statWAvail', '<readingTime>3</readingTime>',
        '<statVarAvail>' + power + '</statVarAvail>', ''],
    ])('validates and retains %s per device and connection', async (path, root, field, required, extra, end) => {
      const pair = factory(() => 100);
      const { app, domain } = makePartnerApp({ persistence: pair.first, resolveConnection: req => req.get('connection-id') ?? 'a' });
      await domain.createConnection('a', AGGREGATOR);
      await domain.createConnection('b', 'b'.repeat(40));
      const { device } = await domain.registerDevice('a', DEVICE_ALPHA);
      await domain.registerDevice('b', DEVICE_ALPHA);
      const other = await domain.registerDevice('a', DEVICE_BETA);
      const base = `/sep2/r/${device.token}`;
      const href = `${base}/${path}`;
      const client = request(app);
      const put = (xml: string) => client.put(href).type('application/sep+xml').send(xml);
      const ns = 'urn:ieee:std:2030.5:ns';
      const quantity = `<${field}>${power}</${field}>`;
      const xml = `<?xml version="1.0"?>\r\n<${root} xmlns="${ns}">\n  ${required}${extra}${quantity}${end}\n</${root}>\n`;
      await client.get(href).expect(404);
      await put(xml).expect(204);
      await client.get(href).expect(200, xml);
      await client.get(href.replace(device.token, other.device.token)).expect(404);
      await client.get(href).set('connection-id', 'b').expect(404);
      await put(xml).set('connection-id', 'b').expect(404);
      const requiredName = required.slice(1, required.indexOf('>'));
      for (const [invalid, element] of [
        [xml.replaceAll(root, 'Other'), root],
        [xml.replace(ns, 'http://ieee.org/2030.5'), root],
        [xml.replaceAll(field, 'rtgW'), 'rtgW'],
        [xml.replace(required, ''), requiredName],
        [xml.replace(quantity, `<${field}>5</${field}>`), field],
        [xml.replace(quantity, quantity.replace('-32768', '32768')), 'value'],
        [xml.replace('-1<', '-129<'), 'multiplier'],
        [xml.replace(power, '<value>1</value>'), 'multiplier'],
        [xml.replace(power, '<multiplier>0</multiplier>'), 'value'],
        [xml.replace(power, '<multiplier>0.5</multiplier><value>1</value>'), 'multiplier'],
        [xml.replace('<value>', '<value xmlns="urn:other">'), 'value'],
        [xml.replace(power, '<value>1</value><multiplier>0</multiplier>'), 'multiplier'],
        [xml.replace(power, '<multiplier>0</multiplier><value>1.5</value>'), 'value'],
        [xml.replace(quantity, quantity + quantity), field],
        [xml.replace(required, '<unexpected/>' + required), 'unexpected'],
        [xml.replace(required + extra, extra + required), requiredName],
      ]) {
        const response = await put(invalid).expect(400);
        expect(response.body.error).toContain(element);
        expect(response.body.error).not.toContain(invalid);
        await client.get(href).expect(200, xml);
      }
      if (path === 'capability') {
        await put(xml.replace(quantity, '')).expect(400);
        await put(xml.replace('<type>1</type>', '')).expect(400);
        await put(xml.replace('00FF', 'FFF')).expect(400);
        await put(xml.replace('00FF', '0011223344')).expect(400);
        await put(xml.replace('<rtgMaxWh>' + rating, '<rtgMaxWh>' + rating.replace('65535', '65536'))).expect(400);
        await put(xml.replace('<rtgMaxVA>' + rating, '<rtgMaxVA>' + rating.replace('65535', '-1'))).expect(400);
      }
      if (path === 'settings') {
        await put(xml.replace(quantity, '')).expect(400);
        await put(xml.replace(end, '')).expect(400);
        await put(xml.replace(end, '<setMinPF/>' + end)).expect(400);
      }
      expect(await domain.telemetry('a')).toHaveLength(1);
      expect(await domain.telemetry('b')).toHaveLength(0);
      const restarted = makePartnerApp({ persistence: pair.restart(), resolveConnection: () => 'a' });
      await request(restarted.app).get(href).expect(200, xml);
      if (path === 'capability') {
        const legacy = serializeDERCapability({ rtgMaxW: 1000, rtgMaxWh: 2000 });
        await put(legacy.replace(ns, 'http://ieee.org/2030.5')).expect(400);
        await put(legacy).expect(204);
        await put(legacy.replace('2000', rating)).expect(400);
        await put(legacy.replace('1000', power)).expect(400);
        await put(legacy.replace('</DERCapability>', '<type>1</type></DERCapability>')).expect(400);
        await client.get(href).expect(200, legacy);
      }
      await domain.deleteDevice('a', DEVICE_ALPHA);
      await domain.registerDevice('a', DEVICE_ALPHA);
      await client.get(href).expect(404);
    });

    it('retains active configuration across server reconstruction and enforces one-device assignment', async () => {
      let clock = 1_000;
      const pair = factory(() => clock);
      const first = new PartnerDomain({ persistence: pair.first, now: () => clock });
      await first.createConnection('partner-a', AGGREGATOR);
      await first.createProgram('partner-a', 'dispatch', 'partner-program', 7);
      await first.registerDevice('partner-a', DEVICE_ALPHA);
      await first.registerDevice('partner-a', DEVICE_BETA);
      await first.moveAssignment('partner-a', 'dispatch', DEVICE_ALPHA);

      clock += 10;
      const restarted = new PartnerDomain({ persistence: pair.restart(), now: () => clock });
      expect(await restarted.connection('partner-a')).toMatchObject({ aggregatorLfdi: AGGREGATOR });
      expect(await restarted.devices('partner-a')).toEqual(expect.arrayContaining([
        expect.objectContaining({ lFDI: DEVICE_ALPHA, assignedProgramIds: ['dispatch'] }),
        expect.objectContaining({ lFDI: DEVICE_BETA, assignedProgramIds: [] }),
      ]));

      await restarted.moveAssignment('partner-a', 'dispatch', DEVICE_BETA);
      expect(await restarted.devices('partner-a')).toEqual(expect.arrayContaining([
        expect.objectContaining({ lFDI: DEVICE_ALPHA, assignedProgramIds: [] }),
        expect.objectContaining({ lFDI: DEVICE_BETA, assignedProgramIds: ['dispatch'] }),
      ]));
    });

    it.each(['assignment', 'device'])('preserves a concurrent move during %s removal', async (removal) => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      await domain.createProgram('test', 'grid', 'AA00');
      await domain.registerDevice('test', DEVICE_ALPHA);
      await domain.registerDevice('test', DEVICE_BETA);
      await domain.moveAssignment('test', 'grid', DEVICE_ALPHA);
      const remove = pair.first.delete.bind(pair.first);
      vi.spyOn(pair.first, 'delete').mockImplementationOnce(async (...args) => {
        await domain.moveAssignment('test', 'grid', DEVICE_BETA);
        return remove(...args);
      });
      if (removal === 'assignment') {
        await expect(domain.removeAssignment('test', 'grid', DEVICE_ALPHA)).rejects.toThrow(/not assigned/);
      } else {
        await domain.deleteDevice('test', DEVICE_ALPHA);
      }
      expect(await domain.device('test', DEVICE_BETA)).toMatchObject({ assignedProgramIds: ['grid'] });
      await domain.removeAssignment('test', 'grid', DEVICE_BETA);
      expect(await domain.device('test', DEVICE_BETA)).toMatchObject({ assignedProgramIds: [] });
    });

    it('preserves the program and controls if assignment wins removal', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      await domain.registerDevice('test', DEVICE_ALPHA);
      const program = await domain.createProgram('test', 'grid', 'AA00');
      const event = await domain.publishControl({
        connectionId: 'test', programId: 'grid', mRID: 'old', start: 100, duration: 60, opModFixedW: 0,
      });
      const remove = pair.first.deleteUnassignedProgram.bind(pair.first);
      vi.spyOn(pair.first, 'deleteUnassignedProgram').mockImplementationOnce(async expected => {
        await domain.moveAssignment('test', 'grid', DEVICE_ALPHA);
        return remove(expected);
      });
      await expect(domain.removeProgram('test', 'grid')).rejects.toThrow(/assignment/);
      expect(await domain.programs('test')).toMatchObject([program]);
      expect(await domain.controls('test')).toEqual([event]);
      expect(await domain.device('test', DEVICE_ALPHA)).toMatchObject({ assignedProgramIds: ['grid'] });
    });

    it.each(['assignment', 'event', 'publish', 'withdraw'])('rejects a stale %s write after program recreation', async action => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      const other = new PartnerDomain({ persistence: pair.restart(), now });
      await domain.createConnection('test', AGGREGATOR);
      await domain.registerDevice('test', DEVICE_ALPHA);
      await domain.createProgram('test', 'grid', 'AA00');
      const setting = {
        connectionId: 'test', programId: 'grid', mRID: 'AA01',
        opModFixedPFInjectW: { displacement: 950, multiplier: -3, excitation: false },
      };
      if (action === 'withdraw') await domain.publishDefault(setting);
      const put = pair.first.put.bind(pair.first);
      vi.spyOn(pair.first, 'put').mockImplementationOnce(async (...args) => {
        await other.removeProgram('test', 'grid');
        await other.createProgram('test', 'grid', 'AA00');
        if (action === 'withdraw') await other.publishDefault(setting);
        return put(...args);
      });
      const writes = {
        assignment: () => domain.moveAssignment('test', 'grid', DEVICE_ALPHA),
        event: () => domain.publishControl({ ...setting, start: 100, duration: 60 }),
        publish: () => domain.publishDefault(setting),
        withdraw: () => domain.withdrawDefault('test', 'grid'),
      };
      await expect(writes[action as keyof typeof writes]()).rejects.toThrow(/program changed/);
      expect(await domain.controls('test')).toEqual([]);
      expect(await domain.device('test', DEVICE_ALPHA)).toMatchObject({ assignedProgramIds: [] });
      expect((await domain.programs('test'))[0].defaultControl?.mRID).toBe(action === 'withdraw' ? 'AA01' : undefined);
    });

    it('keeps removal retryable when saving a response destination fails', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      const program = await domain.createProgram('test', 'grid', 'AA00');
      const event = await domain.publishControl({
        connectionId: 'test', programId: 'grid', mRID: 'active', start: 100, duration: 60, opModFixedW: 0,
      });
      vi.spyOn(pair.first, 'put').mockRejectedValueOnce(new Error('write unavailable'));
      await expect(domain.removeProgram('test', 'grid')).rejects.toThrow(/write unavailable/);
      const restarted = new PartnerDomain({ persistence: pair.restart(), now });
      expect(await restarted.publishedControls('test', 'grid')).toEqual([event]);
      await restarted.removeProgram('test', 'grid');
      expect(await restarted.retainedResponseTarget('test', program.token, 'active')).toBeDefined();
      expect(await restarted.controls('test')).toEqual([]);
    });

    it.each([false, true])('resumes interrupted control deletion with replacement present = %s', async replacement => {
      let clock = 100;
      const now = () => clock;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      const original = await domain.createProgram('test', 'grid', 'AA00');
      const event = { connectionId: 'test', programId: 'grid', start: 100, duration: 60, opModFixedW: 0 };
      await domain.publishControl({ ...event, mRID: 'old' });
      vi.spyOn(pair.first, 'deleteProgramControl').mockRejectedValueOnce(new Error('delete unavailable'));
      await expect(domain.removeProgram('test', 'grid')).rejects.toThrow(/delete unavailable/);
      expect(await domain.programs('test')).toEqual([]);
      expect(await domain.controls('test')).toMatchObject([{ mRID: 'old' }]);
      const target = await domain.retainedResponseTarget('test', original.token, 'old');
      expect(target).toBeDefined();
      clock = 110;
      const restarted = new PartnerDomain({ persistence: pair.restart(), now });
      if (replacement) {
        await restarted.createProgram('test', 'grid', 'AA00');
        await restarted.publishControl({ ...event, mRID: 'new' });
      }
      const programs = await restarted.programs('test');
      await restarted.recoverProgramControls('test', 'grid');
      await restarted.recoverProgramControls('test', 'grid');
      expect(await restarted.programs('test')).toEqual(programs);
      expect((await restarted.controls('test')).map(control => control.mRID)).toEqual(replacement ? ['new'] : []);
      expect(await restarted.retainedResponseTarget('test', original.token, 'old')).toEqual(target);
      if (!replacement) await restarted.createProgram('test', 'grid', 'AA00');
      await expect(restarted.publishControl({ ...event, mRID: 'old' })).resolves.toMatchObject({ mRID: 'old' });
    });

    it('preserves a replacement after the last control deletion loses its acknowledgement', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      const original = await domain.createProgram('test', 'grid', 'AA00');
      const event = { connectionId: 'test', programId: 'grid', mRID: 'event', start: 100, duration: 60, opModFixedW: 0 };
      await domain.publishControl(event);
      const remove = pair.first.deleteProgramControl.bind(pair.first);
      vi.spyOn(pair.first, 'deleteProgramControl').mockImplementationOnce(async control => {
        await remove(control);
        throw new Error('acknowledgement lost');
      });
      await expect(domain.removeProgram('test', 'grid')).rejects.toThrow(/acknowledgement lost/);
      const restarted = new PartnerDomain({ persistence: pair.restart(), now });
      const replacement = await restarted.createProgram('test', 'grid', 'AA00');
      const current = await restarted.publishControl(event);
      await restarted.recoverProgramControls('test', 'grid');
      expect(await restarted.programs('test')).toMatchObject([replacement]);
      expect(await restarted.publishedControls('test', 'grid')).toEqual([current]);
      expect(await restarted.retainedResponseTarget('test', original.token, 'event')).toBeDefined();
      expect(await restarted.retainedResponseTarget('test', replacement.token, 'event')).toBeUndefined();
    });

    it('requires a fresh cleanup snapshot if a control is published during removal', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      const other = new PartnerDomain({ persistence: pair.restart(), now });
      await domain.createConnection('test', AGGREGATOR);
      const program = await domain.createProgram('test', 'grid', 'AA00');
      const remove = pair.first.deleteUnassignedProgram.bind(pair.first);
      vi.spyOn(pair.first, 'deleteUnassignedProgram').mockImplementationOnce(async expected => {
        await other.publishControl({
          connectionId: 'test', programId: 'grid', mRID: 'AA02', start: 100, duration: 60,
          opModFixedPFInjectW: { displacement: 950, multiplier: -3, excitation: false },
        });
        return remove(expected);
      });
      await expect(domain.removeProgram('test', 'grid')).rejects.toThrow(/program changed/);
      expect(await other.publishedControls('test', 'grid')).toMatchObject([{ mRID: 'AA02' }]);
      await domain.removeProgram('test', 'grid');
      expect(await other.retainedResponseTarget('test', program.token, 'AA02')).toBeDefined();
      expect(await other.controls('test')).toEqual([]);
    });

    it('cleans up only controls of the removed program instance', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      const other = new PartnerDomain({ persistence: pair.restart(), now });
      await domain.createConnection('test', AGGREGATOR);
      await domain.createProgram('test', 'grid', 'AA00');
      const event = { connectionId: 'test', programId: 'grid', start: 100, duration: 60, opModFixedW: 0 };
      const old = await domain.publishControl({ ...event, mRID: 'old' });
      const remove = pair.first.deleteUnassignedProgram.bind(pair.first);
      vi.spyOn(pair.first, 'deleteUnassignedProgram').mockImplementationOnce(async expected => {
        const removed = await remove(expected);
        await other.createProgram('test', 'grid', 'AA00');
        await other.publishControl({ ...event, mRID: 'new' });
        expect(await other.publishedControls('test', 'grid')).toMatchObject([{ mRID: 'new' }]);
        return removed;
      });
      await domain.removeProgram('test', 'grid');
      expect(await domain.controls('test')).toMatchObject([{ mRID: 'new' }]);
      await other.publishControl({ ...event, mRID: 'old' });
      await pair.first.deleteProgramControl(old);
      expect(await domain.controls('test')).toHaveLength(2);
    });

    it('keeps the first terminal transition when cancellation races a response', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      await domain.createProgram('test', 'grid', 'AA00');
      const event = {
        connectionId: 'test', programId: 'grid', start: 100, duration: 60,
        opModFixedPFInjectW: { displacement: 950, multiplier: -3, excitation: false },
      };
      await domain.publishControl({ ...event, mRID: 'AA01' });
      const [cancelled, response] = await Promise.all([
        domain.cancelControl('test', 'grid', 'AA01'),
        domain.completeControl('test', 'AA01'),
      ]);
      expect(response).toEqual(cancelled);
      expect(await domain.controls('test')).toMatchObject([{ currentStatus: 2 }]);
      await domain.publishControl({ ...event, mRID: 'AA02' });
      const [completion, cancellation] = await Promise.allSettled([
        domain.completeControl('test', 'AA02'),
        domain.cancelControl('test', 'grid', 'AA02'),
      ]);
      expect(completion.status).toBe('fulfilled');
      expect(cancellation.status).toBe('rejected');
    });

    it('loads legacy fixed-power events alongside durable grid settings and preserves cancellation across restarts', async () => {
      const now = () => 100;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now });
      await domain.createConnection('test', AGGREGATOR);
      const program = await domain.createProgram('test', 'grid', 'AA00');
      await pair.first.put({ ...program, token: opaqueToken('program', 'test', 'grid') });
      const scope = { connectionId: 'test', programId: 'grid' };
      const timing = { start: 100, duration: 60 };
      await pair.first.put({
        ...scope, ...timing, recordType: 'control', id: 'old', mRID: 'old', opModFixedW: -500,
        currentStatus: 1, creationTime: 100, createdAt: 100, updatedAt: 100, responseRequired: '03',
      });
      const curve = {
        mRID: 'BB01', xMultiplier: -2, yMultiplier: -2, yRefType: 2, openLoopTms: 10,
        autonomousVRefEnable: false, autonomousVRefTimeConstant: 0,
        CurveData: [{ xvalue: 9200, yvalue: 3000 }, { xvalue: 10700, yvalue: -3000 }],
      };
      await domain.publishDefault({ ...scope, mRID: 'AA01', opModVoltVar: curve });
      const event = { ...scope, ...timing, mRID: 'AA02', opModVoltVar: { ...curve, mRID: 'BB02' } };
      const original = await domain.publishControl(event);
      await expect(domain.publishControl(event)).rejects.toThrow(/immutable/);
      await expect(domain.cancelControl('test', 'other', 'AA02')).rejects.toThrow(/not found/);
      await domain.cancelControl('test', 'grid', 'AA02');
      const restarted = new PartnerDomain({ persistence: pair.restart(), now });
      expect((await restarted.programs('test'))[0].defaultControl?.curve).toMatchObject({ ...curve, curveType: 11 });
      expect(await restarted.publishedControls('test', 'grid')).toEqual(expect.arrayContaining([
        expect.objectContaining({ mRID: 'old', opModFixedW: -500 }),
        expect.objectContaining({ ...original, currentStatus: 2, completedAt: 100 }),
      ]));
      await restarted.withdrawDefault('test', 'grid');
      expect((await domain.programs('test'))[0].defaultControl).toBeUndefined();
    });

    it('makes EndDevice registration idempotent and keeps partner records isolated', async () => {
      const pair = factory(() => 1_000);
      const domain = new PartnerDomain({ persistence: pair.first, now: () => 1_000 });
      await domain.createConnection('partner-a', AGGREGATOR);
      await domain.createConnection('partner-b', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      expect((await domain.registerDevice('partner-a', DEVICE_ALPHA)).created).toBe(true);
      expect((await domain.registerDevice('partner-a', DEVICE_ALPHA)).created).toBe(false);
      await domain.recordExchange({ connectionId: 'partner-a', recordType: 'telemetry', category: 'mup-standard', deviceLfdi: DEVICE_ALPHA });
      expect(await domain.telemetry('partner-a')).toHaveLength(1);
      expect(await domain.telemetry('partner-b')).toHaveLength(0);
      expect((await pair.first.findConnectionByAggregatorLfdi(AGGREGATOR))?.connectionId).toBe('partner-a');
    });

    it('moves the certificate lookup when an aggregator identity rotates', async () => {
      const pair = factory(() => 1_000);
      const domain = new PartnerDomain({ persistence: pair.first, now: () => 1_000 });
      const replacement = 'cccccccccccccccccccccccccccccccccccccccc';
      await domain.createConnection('partner-a', AGGREGATOR);

      await domain.rotateConnectionIdentity('partner-a', replacement);

      expect((await pair.first.findConnectionByAggregatorLfdi(AGGREGATOR))?.connectionId).toBe('partner-a');
      expect((await pair.first.findConnectionByAggregatorLfdi(replacement))?.connectionId).toBe('partner-a');
      await domain.revokeConnectionIdentity('partner-a', AGGREGATOR);
      expect(await pair.first.findConnectionByAggregatorLfdi(AGGREGATOR)).toBeUndefined();
      await expect(domain.revokeConnectionIdentity('partner-a', replacement)).rejects.toThrow(/active/i);
    });

    it('atomically gives a concurrently claimed aggregator LFDI to exactly one connection', async () => {
      const pair = factory(() => 1_000);
      const first = new PartnerDomain({ persistence: pair.first, now: () => 1_000 });
      const second = new PartnerDomain({ persistence: pair.restart(), now: () => 1_000 });

      const attempts = await Promise.allSettled([
        first.createConnection('partner-a', AGGREGATOR),
        second.createConnection('partner-b', AGGREGATOR),
      ]);

      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
      expect(attempts.filter((attempt) => attempt.status === 'rejected')).toHaveLength(1);
      const owner = await pair.first.findConnectionByAggregatorLfdi(AGGREGATOR);
      expect(owner?.connectionId).toMatch(/^partner-[ab]$/);
      expect([
        await pair.first.get('partner-a', 'connection', 'partner-a'),
        await pair.first.get('partner-b', 'connection', 'partner-b'),
      ].filter(Boolean)).toHaveLength(1);
    });
  });
}

for (const [name, factory] of [['memory', memoryPair], ['dynamodb', dynamoPair]] as const) {
  describe(`${name} bounded history retention`, () => {
    it('replaces an expired response during retained delivery and deduplicates live retries', async () => {
      let clock = 100;
      const now = () => clock;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now, retention: { historySeconds: 30 } });
      await domain.createConnection('test', AGGREGATOR);
      const program = await domain.createProgram('test', 'grid', 'AA00');
      await domain.publishControl({
        connectionId: 'test', programId: 'grid', mRID: 'event', start: 100, duration: 60, opModFixedW: 0,
      });
      const response = {
        connectionId: 'test', recordType: 'response' as const, id: 'receipt', category: 'status-1',
        deviceLfdi: DEVICE_ALPHA, subject: 'event',
      };
      const first = await domain.recordExchange(response);
      clock = 120;
      await domain.removeProgram('test', 'grid');
      expect(await domain.recordExchange(response)).toEqual(first);
      clock = 135;
      expect(await domain.retainedResponseTarget('test', program.token, 'event')).toBeDefined();
      const retry = await domain.recordExchange(response);
      expect(retry).toMatchObject({ id: 'receipt', createdAt: 135, expiresAt: 165 });
      clock = 136;
      expect(await domain.recordExchange(response)).toEqual(retry);
      expect(await domain.responses('test')).toEqual([retry]);
    });

    it('retains only the original response destination for the configured history window', async () => {
      let clock = 100;
      const now = () => clock;
      const pair = factory(now);
      const domain = new PartnerDomain({ persistence: pair.first, now, retention: { historySeconds: 30 } });
      await domain.createConnection('test', AGGREGATOR);
      const program = await domain.createProgram('test', 'grid', 'AA00');
      const event = { connectionId: 'test', programId: 'grid', start: 100, duration: 60, opModFixedW: 0 };
      await domain.publishControl({ ...event, mRID: 'active' });
      await domain.publishControl({ ...event, mRID: 'silent', responseRequired: '00' });
      await domain.removeProgram('test', 'grid');
      const restarted = new PartnerDomain({ persistence: pair.restart(), now });
      clock = 129;
      expect(await restarted.retainedResponseTarget('test', program.token, 'active')).toBeDefined();
      expect(await restarted.retainedResponseTarget('other', program.token, 'active')).toBeUndefined();
      expect(await restarted.retainedResponseTarget('test', 'unknown', 'active')).toBeUndefined();
      expect(await restarted.retainedResponseTarget('test', program.token, 'silent')).toBeUndefined();
      clock = 130;
      expect(await restarted.retainedResponseTarget('test', program.token, 'active')).toBeUndefined();
    });

    it('retains grid history for 30 seconds beyond the interval with or without a response', async () => {
      let clock = 100;
      const now = () => clock;
      const domain = new PartnerDomain({ persistence: factory(now).first, now, retention: { historySeconds: 30 } });
      await domain.createConnection('test', AGGREGATOR);
      await domain.createProgram('test', 'grid', 'AA00');
      for (const mRID of ['AA01', 'AA02', 'AA03']) {
        await domain.publishControl({
          connectionId: 'test', programId: 'grid', start: 110, duration: 60, mRID,
          responseRequired: mRID === 'AA01' ? '00' : '07',
          opModFixedPFInjectW: { displacement: 950, multiplier: -3, excitation: false },
        });
      }
      await domain.cancelControl('test', 'grid', 'AA02');
      await domain.completeControl('test', 'AA03');
      clock = 169;
      expect(await domain.publishedControls('test', 'grid')).toMatchObject([
        { currentStatus: 1 }, { currentStatus: 2 }, { currentStatus: 1 },
      ]);
      clock = 199;
      expect(await domain.publishedControls('test', 'grid')).toEqual([]);
      expect(await domain.controls('test')).toHaveLength(3);
      clock = 200;
      expect(await domain.controls('test')).toEqual([]);
    });

    it('expires completed controls and exchange history while active configuration survives', async () => {
      let clock = 100;
      const pair = factory(() => clock);
      const domain = new PartnerDomain({ persistence: pair.first, now: () => clock, retention: { historySeconds: 30 } });
      await domain.createConnection('partner-a', AGGREGATOR);
      await domain.createProgram('partner-a', 'dispatch', 'partner-program');
      await domain.registerDevice('partner-a', DEVICE_ALPHA);
      await domain.publishControl({ connectionId: 'partner-a', programId: 'dispatch', mRID: 'control-a', start: 100, duration: 60, opModFixedW: -500 });
      await domain.completeControl('partner-a', 'control-a', 3);
      await domain.recordExchange({ connectionId: 'partner-a', recordType: 'response', category: 'status-3', subject: 'control-a' });

      clock = 131;
      expect(await domain.controls('partner-a')).toHaveLength(0);
      expect(await domain.responses('partner-a')).toHaveLength(0);
      expect(await domain.devices('partner-a')).toHaveLength(1);
      expect(await domain.programs('partner-a')).toHaveLength(1);
    });
  });
}

it('immediately hides withdrawn defaults and removed assignments during DynamoDB replication lag', async () => {
  const client = new FakeDocumentClient();
  const persistence = new DynamoPartnerPersistence({
    client: client as unknown as DynamoDBDocumentClient, tableName: 'partner-state',
  });
  const domain = new PartnerDomain({ persistence });
  await domain.createConnection('test', AGGREGATOR);
  await domain.createProgram('test', 'grid', 'AA00');
  await domain.registerDevice('test', DEVICE_ALPHA);
  await domain.moveAssignment('test', 'grid', DEVICE_ALPHA);
  await domain.publishDefault({
    connectionId: 'test', programId: 'grid', mRID: 'AA01',
    opModFixedPFInjectW: { displacement: 950, multiplier: -3, excitation: false },
  });
  client.pauseReplication();
  await domain.withdrawDefault('test', 'grid');
  await domain.removeAssignment('test', 'grid', DEVICE_ALPHA);
  expect((await domain.programs('test'))[0].defaultControl).toBeUndefined();
  expect(await domain.device('test', DEVICE_ALPHA)).toMatchObject({ assignedProgramIds: [] });
});

describe('dynamodb transaction error handling', () => {
  it('propagates transaction conflicts instead of reporting an LFDI collision', async () => {
    const client = new FakeDocumentClient();
    client.cancelNextTransaction([{ Code: 'TransactionConflict' }]);
    const persistence = new DynamoPartnerPersistence({
      client: client as unknown as DynamoDBDocumentClient,
      tableName: 'partner-state',
      now: () => 1_000,
    });
    const domain = new PartnerDomain({ persistence, now: () => 1_000 });

    await expect(domain.createConnection('partner-a', AGGREGATOR)).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
  });
});

class FakeDocumentClient {
  readonly #items = new Map<string, Record<string, unknown>>();
  #replica?: Array<Record<string, unknown>>;

  pauseReplication(): void {
    this.#replica = structuredClone([...this.#items.values()]);
  }

  #nextTransactionCancellation?: Array<{ Code: string }>;

  cancelNextTransaction(reasons: Array<{ Code: string }>): void {
    this.#nextTransactionCancellation = reasons;
  }

  async send(command: { constructor: { name: string }; input: Record<string, any> }): Promise<Record<string, any>> {
    const { input } = command;
    if (command.constructor.name === 'PutCommand') {
      const item = structuredClone(input.Item);
      const key = `${item.PK}|${item.SK}`;
      const existing = this.#items.get(key);
      if ((input.ConditionExpression === 'attribute_not_exists(PK)' && existing)
        || (input.ConditionExpression === 'attribute_not_exists(PK) OR expiresAt <= :now' && existing
          && !(typeof existing.expiresAt === 'number' && existing.expiresAt <= input.ExpressionAttributeValues[':now']))
        || (input.ConditionExpression === '#record = :expected'
          && !isDeepStrictEqual(this.#items.get(key)?.record, input.ExpressionAttributeValues[':expected']))) {
        throw Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
      }
      this.#items.set(key, item);
      return {};
    }
    if (command.constructor.name === 'GetCommand') {
      return { Item: structuredClone(this.#items.get(`${input.Key.PK}|${input.Key.SK}`)) };
    }
    if (command.constructor.name === 'DeleteCommand') {
      const key = `${input.Key.PK}|${input.Key.SK}`;
      const record = this.#items.get(key)?.record as { targetLfdi?: string; programId?: string; programToken?: string } | undefined;
      if (input.ConditionExpression === '#record.targetLfdi = :target'
        && record?.targetLfdi !== input.ExpressionAttributeValues[':target']) {
        throw Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
      }
      if (input.ConditionExpression?.startsWith('#record.programId = :id')
        && (record?.programId !== input.ExpressionAttributeValues[':id']
          || record?.programToken !== input.ExpressionAttributeValues[':token'])) {
        throw Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
      }
      this.#items.delete(key);
      return {};
    }
    if (command.constructor.name === 'TransactWriteCommand') {
      if (this.#nextTransactionCancellation) {
        const CancellationReasons = this.#nextTransactionCancellation;
        this.#nextTransactionCancellation = undefined;
        throw Object.assign(new Error('transaction cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons,
        });
      }
      const operations = input.TransactItems as Array<Record<string, any>>;
      for (const operation of operations) {
        const write = operation.Put ?? operation.Delete ?? operation.Update ?? operation.ConditionCheck;
        const existing = this.#items.get(`${(write.Item ?? write.Key).PK}|${(write.Item ?? write.Key).SK}`);
        if (write.ConditionExpression === 'attribute_not_exists(PK)' && existing) {
          throw transactionConditionalFailure();
        }
        if (write.ConditionExpression === '#record = :expected'
          && !isDeepStrictEqual(existing?.record, write.ExpressionAttributeValues[':expected'])) {
          throw transactionConditionalFailure();
        }
        if (write.ConditionExpression === '#record.#token = :token'
          && (existing?.record as { token?: string } | undefined)?.token !== write.ExpressionAttributeValues[':token']) {
          throw transactionConditionalFailure();
        }
        if (write.ConditionExpression?.includes('connectionId = :connectionId')
          && existing
          && existing.connectionId !== write.ExpressionAttributeValues[':connectionId']) {
          throw transactionConditionalFailure();
        }
      }
      for (const operation of operations) {
        if (operation.Put) {
          const item = structuredClone(operation.Put.Item);
          this.#items.set(`${item.PK}|${item.SK}`, item);
        } else if (operation.Update) {
          const { Key, ExpressionAttributeValues } = operation.Update;
          const program = this.#items.get(`${Key.PK}|${Key.SK}`)!.record as { controlRevision?: number };
          program.controlRevision = (program.controlRevision ?? ExpressionAttributeValues[':zero']) + ExpressionAttributeValues[':one'];
        } else if (operation.Delete) {
          this.#items.delete(`${operation.Delete.Key.PK}|${operation.Delete.Key.SK}`);
        }
      }
      return {};
    }
    if (command.constructor.name === 'QueryCommand') {
      const values = input.ConsistentRead || !this.#replica ? [...this.#items.values()] : this.#replica;
      const items = input.IndexName
        ? values.filter((item) => item.GSI1PK === input.ExpressionAttributeValues[':pk'])
        : values.filter((item) => item.PK === input.ExpressionAttributeValues[':pk']
          && String(item.SK).startsWith(input.ExpressionAttributeValues[':prefix']));
      return { Items: structuredClone(items.slice(0, input.Limit ?? items.length)) };
    }
    throw new Error(`unsupported command ${command.constructor.name}`);
  }
}

function transactionConditionalFailure(): Error {
  return Object.assign(new Error('transaction cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
  });
}
