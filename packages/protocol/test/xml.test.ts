import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  parseDERCapability,
  parseDERControlList,
  parseDERControlResponse,
  parseDERProgramList,
  parseDERStatus,
  parseDeviceCapability,
  parseEndDeviceList,
  parseFunctionSetAssignmentsList,
  parseMirrorMeterReading,
  parseMirrorUsagePoint,
  parseMirrorUsagePointList,
  serializeDERCapability,
  serializeDERControl,
  serializeDERControlResponse,
  serializeDERStatus,
  serializeEndDevice,
  serializeMirrorMeterReading,
  serializeMirrorUsagePoint,
} from '../src/xml.js';
import { Uom } from '../src/uom.js';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

describe('xml', () => {
  it('emits EventStatus, interval and power factor in schema order regardless of input key order', () => {
    const xml = serializeDERControl({
      mRID: 'AA02', responseRequired: '00', creationTime: 100,
      EventStatus: { potentiallySuperseded: false, dateTime: 101, currentStatus: 1 },
      interval: { start: 101, duration: 60 },
      DERControlBase: { opModFixedPFInjectW: { multiplier: -3, excitation: true, displacement: 950 } },
    });
    expect(xml.replace(/>\s+</g, '><')).toContain(
      '<mRID>AA02</mRID><creationTime>100</creationTime><EventStatus><currentStatus>1</currentStatus>'
      + '<dateTime>101</dateTime><potentiallySuperseded>false</potentiallySuperseded></EventStatus>'
      + '<interval><duration>60</duration><start>101</start></interval><DERControlBase><opModFixedPFInjectW>'
      + '<displacement>950</displacement><excitation>true</excitation><multiplier>-3</multiplier>'
      + '</opModFixedPFInjectW></DERControlBase>',
    );
  });

  it('appends a zero check digit when the first 36 bits give decimal 19', () => {
    const xml = serializeEndDevice({ lFDI: '000000013'.padEnd(40, 'f') });
    expect(xml).toContain('<sFDI>190</sFDI>');
  });

  it('uses all 36 bits even when the prefix exceeds 32 bits', () => {
    expect(serializeEndDevice({ lFDI: 'f'.repeat(40) })).toContain('<sFDI>687194767357</sFDI>');
  });

  it('serializes a MirrorMeterReading with the 2030.5 namespace and ReadingType', () => {
    const xml = serializeMirrorMeterReading({
      mRID: 'AABB', description: 'Real Power(W)',
      ReadingType: { uom: Uom.W, flowDirection: 1, powerOfTenMultiplier: 0 },
      Reading: { timePeriod: { start: 1000, duration: 0 }, value: 4200 },
    });
    expect(xml).toContain('xmlns="urn:ieee:std:2030.5:ns"');
    expect(xml).toContain('<uom>38</uom>');
    expect(xml).toContain('<value>4200</value>');
  });

  it('parses a DERControlList into typed DERControls', () => {
    const xml = `<?xml version="1.0"?>
<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="1" results="1">
  <DERControl replyTo="/responses/random" responseRequired="03"><mRID>EE01</mRID><creationTime>10</creationTime>
    <EventStatus><currentStatus>1</currentStatus><dateTime>11</dateTime><potentiallySuperseded>false</potentiallySuperseded></EventStatus>
    <interval><start>20</start><duration>600</duration></interval>
    <DERControlBase><opModMaxLimW>5000</opModMaxLimW></DERControlBase>
  </DERControl>
</DERControlList>`;
    const list = parseDERControlList(xml);
    expect(list.items).toHaveLength(1);
    expect(list.items[0].DERControlBase.opModMaxLimW).toBe(5000);
    expect(list.items[0]).toMatchObject({
      replyTo: '/responses/random',
      responseRequired: '03',
      EventStatus: { currentStatus: 1, dateTime: 11, potentiallySuperseded: false },
    });
  });

  it('preserves a numeric-looking mRID exactly (no lossy number coercion)', () => {
    const xml = `<?xml version="1.0"?>
<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="1" results="1">
  <DERControl><mRID>1000000000000001</mRID><creationTime>10</creationTime>
    <EventStatus><currentStatus>1</currentStatus></EventStatus>
    <interval><start>20</start><duration>600</duration></interval>
    <DERControlBase><opModMaxLimW>5000</opModMaxLimW></DERControlBase>
  </DERControl>
</DERControlList>`;
    const list = parseDERControlList(xml);
    expect(list.items[0].mRID).toBe('1000000000000001');
  });

  it('parses a path-randomized discovery graph and list metadata', () => {
    const capability = parseDeviceCapability(fixture('device-capability.xml'));
    expect(capability).toEqual({
      pollRate: 30,
      EndDeviceListLink: '/partner/end-devices-v2',
      MirrorUsagePointListLink: '/metering/mirrors-green',
      TimeLink: '/clock/current',
    });

    const endDevices = parseEndDeviceList(fixture('end-device-list.xml'));
    expect(endDevices).toMatchObject({
      all: 2,
      results: 1,
      pollRate: 45,
      nextHref: '/partner/end-devices-v2?s=1',
    });
    expect(endDevices.items[0]).toEqual({
      href: '/partner/end-devices-v2/device-alpha-alpha',
      lFDI: '0123456789abcdef0123456789abcdef01234567',
      FunctionSetAssignmentsListLink: '/assignments/summer-a',
      DERListLink: '/devices/device-alpha-alpha/ders',
    });

    const assignments = parseFunctionSetAssignmentsList(fixture('fsa-list.xml'));
    expect(assignments.items[0]).toEqual({
      href: '/assignments/summer-a/primary',
      mRID: 'FSA-DEVICE-ALPHA-A',
      DERProgramListLink: '/programs/blue-fleet',
    });

    const programs = parseDERProgramList(fixture('der-program-list.xml'));
    expect(programs.items[0]).toEqual({
      href: '/programs/blue-fleet/dispatch',
      mRID: 'PROGRAM-BLUE',
      primacy: 2,
      DERControlListLink: '/controls/program-blue',
    });

    const controls = parseDERControlList(fixture('der-control-list.xml'));
    expect(controls).toMatchObject({ all: 3, results: 1, pollRate: 15, nextHref: '/controls/program-blue?s=1' });
    expect(controls.items[0]).toMatchObject({ href: '/controls/program-blue/control-A', mRID: 'CONTROL-A' });
  });

  it('round-trips lifecycle and standard telemetry resources', () => {
    const response = {
      createdDateTime: 1_725_000_000,
      endDeviceLFDI: '0123456789abcdef0123456789abcdef01234567',
      status: 3 as const,
      subject: 'CONTROL-A',
    };
    expect(parseDERControlResponse(serializeDERControlResponse(response))).toEqual(response);

    const usagePoint = {
      mRID: 'MUP-DEVICE-ALPHA-A',
      description: 'DEVICE_ALPHA standard lane',
      postRate: 300,
      deviceLFDI: response.endDeviceLFDI,
      MirrorMeterReadings: [{
        mRID: 'REAL-POWER',
        ReadingType: { uom: Uom.W, dataQualifier: 12, powerOfTenMultiplier: 0 },
        Reading: { timePeriod: { start: 1_725_000_000, duration: 60 }, value: -3000 },
      }],
    };
    expect(parseMirrorUsagePoint(serializeMirrorUsagePoint(usagePoint))).toEqual(usagePoint);

    const status = {
      readingTime: 1_725_000_001,
      operationalModeStatus: { value: 2 },
      genConnectStatus: { value: 1 },
      alarmStatus: { value: 0 },
      stateOfChargeStatus: { value: 5500 },
      storConnectStatus: { value: 1 },
    };
    expect(parseDERStatus(serializeDERStatus(status))).toEqual(status);

    const capability = {
      rtgMaxW: 12_000,
      rtgMaxWh: 20_000,
      rtgMaxChargeRateW: 8_000,
      rtgMaxDischargeRateW: 10_000,
    };
    expect(parseDERCapability(serializeDERCapability(capability))).toEqual(capability);
  });

  it('rejects hostile, ambiguous, malformed, and oversized XML', () => {
    expect(() => parseDeviceCapability('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><DeviceCapability/>'))
      .toThrow(/DTD|entity/i);

    expect(() => parseDERControlList(`<DERControlList xmlns="urn:ieee:std:2030.5:ns">
      <DERControl><mRID>A</mRID><creationTime>not-a-number</creationTime>
        <EventStatus><currentStatus>1</currentStatus></EventStatus>
        <interval><start>20</start><duration>60</duration></interval><DERControlBase/>
      </DERControl></DERControlList>`)).toThrow(/creationTime/i);

    expect(() => parseDERControlList(`<DERControlList xmlns="urn:ieee:std:2030.5:ns">
      <DERControl><mRID>A</mRID><mRID>B</mRID><creationTime>1</creationTime>
        <EventStatus><currentStatus>1</currentStatus></EventStatus>
        <interval><start>20</start><duration>60</duration></interval><DERControlBase/>
      </DERControl></DERControlList>`)).toThrow(/mRID.*singleton/i);

    expect(() => parseDeviceCapability(
      '<DeviceCapability><pollRate>30</pollRate></DeviceCapability>',
      { maxBytes: 16 },
    )).toThrow(/size limit/i);

    expect(() => parseDeviceCapability(
      '<DeviceCapability xmlns="urn:not-ieee"><pollRate>30</pollRate></DeviceCapability>',
    )).toThrow(/2030\.5 XML namespace/i);
  });

  describe('DERStatus', () => {
    const SCHEMA_ORDER = [
      'alarmStatus', 'genConnectStatus', 'inverterStatus', 'localControlModeStatus', 'manufacturerStatus',
      'operationalModeStatus', 'readingTime', 'stateOfChargeStatus', 'storageModeStatus', 'storConnectStatus',
    ];
    const elementOrder = (xml: string): string[] =>
      [...xml.matchAll(/^  <(\w+)/gm)].map((match) => match[1]);
    const every = {
      readingTime: 1_725_000_100,
      alarmStatus: { value: 0x24 },
      genConnectStatus: { dateTime: 1_725_000_090, value: 0x1b },
      inverterStatus: { dateTime: 1_725_000_091, value: 4 },
      localControlModeStatus: { dateTime: 1_725_000_092, value: 1 },
      manufacturerStatus: { dateTime: 1_725_000_093, value: 'E<&>12' },
      operationalModeStatus: { dateTime: 1_725_000_094, value: 2 },
      stateOfChargeStatus: { dateTime: 1_725_000_095, value: 5730 },
      storageModeStatus: { dateTime: 1_725_000_096, value: 1 },
      storConnectStatus: { dateTime: 1_725_000_097, value: 0x07 },
    };

    it('round-trips every field, no optional field, and some fields in both encodings', () => {
      const some = {
        readingTime: 1_725_000_100,
        manufacturerStatus: { dateTime: 1_725_000_093, value: 'OK' },
        storageModeStatus: { dateTime: 1_725_000_096, value: 2 },
        genConnectStatus: { dateTime: 1_725_000_090, value: 1 },
      };
      for (const encoding of ['legacy', 'standard'] as const) {
        for (const status of [every, { readingTime: 7 }, some]) {
          expect(parseDERStatus(serializeDERStatus(status, { encoding }), { encoding })).toEqual(status);
        }
      }
      expect(elementOrder(serializeDERStatus({ readingTime: 7 }, { encoding: 'standard' }))).toEqual(['readingTime']);
    });

    it.each([1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid standard readingTime %s', (readingTime) => {
      expect(() => serializeDERStatus({ readingTime }, { encoding: 'standard' })).toThrow(/readingTime/);
    });

    it('requires timestamps and schema-valid values for standard status elements', () => {
      for (const [field, element] of Object.entries(every)) {
        if (typeof element === 'number' || !('dateTime' in element)) continue;
        const status = { ...every, [field]: { value: element.value } };
        expect(() => serializeDERStatus(status, { encoding: 'standard' })).toThrow(/dateTime/);
        expect(() => serializeDERStatus(status)).not.toThrow();
      }
      for (const [field, value] of [
        ['operationalModeStatus', 256], ['storageModeStatus', -1], ['localControlModeStatus', 1.5],
        ['inverterStatus', 256], ['stateOfChargeStatus', 10001], ['stateOfChargeStatus', -1],
        ['manufacturerStatus', '1234567'],
      ] as const) {
        const status = { ...every, [field]: { dateTime: 1, value } };
        expect(() => serializeDERStatus(status, { encoding: 'standard' })).toThrow(field);
      }
    });

    it('emits the IEEE 2030.5-2018 element order, dateTime before value, and HexBinary bit fields in the standard encoding', () => {
      const xml = serializeDERStatus(every, { encoding: 'standard' });
      expect(elementOrder(xml)).toEqual(SCHEMA_ORDER);
      expect(xml).toContain('<alarmStatus>00000024</alarmStatus>');
      expect(xml).toContain('<genConnectStatus>\n    <dateTime>1725000090</dateTime>\n    <value>1B</value>\n  </genConnectStatus>');
      expect(xml).toContain('<storConnectStatus>\n    <dateTime>1725000097</dateTime>\n    <value>07</value>');
      expect(xml).toContain('<stateOfChargeStatus>\n    <dateTime>1725000095</dateTime>\n    <value>5730</value>');
      expect(xml).toContain('<value>E&lt;&amp;&gt;12</value>');
      expect(() => serializeDERStatus({ readingTime: 1, genConnectStatus: { dateTime: 1, value: 256 } }, { encoding: 'standard' }))
        .toThrow(/HexBinary8/);
      expect(() => parseDERStatus(xml.replace('<value>1B</value>', '<value>1G</value>'), { encoding: 'standard' }))
        .toThrow(/HexBinary8/);
    });

    it('keeps the legacy document byte for byte and appends newer fields in schema order', () => {
      const original = {
        readingTime: 1_725_000_001,
        operationalModeStatus: { value: 2 },
        genConnectStatus: { value: 1 },
        alarmStatus: { value: 0 },
        stateOfChargeStatus: { value: 54 },
        storConnectStatus: { value: 1 },
      };
      expect(serializeDERStatus(original)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<DERStatus xmlns="urn:ieee:std:2030.5:ns">
  <readingTime>1725000001</readingTime>
  <operationalModeStatus>
    <value>2</value>
  </operationalModeStatus>
  <genConnectStatus>
    <value>1</value>
  </genConnectStatus>
  <alarmStatus>
    <value>0</value>
  </alarmStatus>
  <stateOfChargeStatus>
    <value>54</value>
  </stateOfChargeStatus>
  <storConnectStatus>
    <value>1</value>
  </storConnectStatus>
</DERStatus>
`);
      expect(elementOrder(serializeDERStatus(every))).toEqual([
        'readingTime', 'operationalModeStatus', 'genConnectStatus', 'alarmStatus', 'stateOfChargeStatus', 'storConnectStatus',
        'inverterStatus', 'localControlModeStatus', 'manufacturerStatus', 'storageModeStatus',
      ]);
    });
  });

  it('represents definition-only MirrorMeterReadings without fabricating an observation', () => {
    const definition = {
      mRID: 'AABBCCDDEEFF00112233445566778899',
      description: 'Phase A-to-neutral voltage',
      ReadingType: { uom: Uom.Voltage, dataQualifier: 12, phase: 129, powerOfTenMultiplier: -1 },
    };
    const usagePoint = {
      mRID: '00112233445566778899AABBCCDDEEFF',
      deviceLFDI: '1111111111111111111111111111111111111111',
      MirrorMeterReadings: [],
      MirrorMeterReadingDefinitions: [definition],
    };
    const xml = serializeMirrorUsagePoint(usagePoint);
    expect(xml).not.toContain('<Reading>');
    expect(xml).toContain('<phase>129</phase>\n      <powerOfTenMultiplier>-1</powerOfTenMultiplier>');
    expect(parseMirrorUsagePoint(xml)).toEqual(usagePoint);

    const list = parseMirrorUsagePointList(`<MirrorUsagePointList xmlns="urn:ieee:std:2030.5:ns" all="1" results="1">
      <MirrorUsagePoint href="/mup/9"><mRID>A1</mRID><deviceLFDI>11</deviceLFDI>
        <MirrorMeterReading><mRID>B1</mRID><ReadingType><uom>38</uom></ReadingType></MirrorMeterReading>
        <MirrorMeterReading><mRID>B2</mRID><ReadingType><uom>63</uom></ReadingType>
          <Reading><timePeriod><start>5</start><duration>0</duration></timePeriod><value>-4</value></Reading></MirrorMeterReading>
      </MirrorUsagePoint></MirrorUsagePointList>`);
    expect(list.items[0].MirrorMeterReadingDefinitions).toEqual([{ mRID: 'B1', ReadingType: { uom: 38 } }]);
    expect(list.items[0].MirrorMeterReadings.map(({ mRID, Reading }) => [mRID, Reading.value])).toEqual([['B2', -4]]);

    const reading = { ...definition, Reading: { timePeriod: { start: 9, duration: 0 }, value: 2397 } };
    expect(parseMirrorMeterReading(serializeMirrorMeterReading(reading))).toEqual(reading);
    expect(() => parseMirrorMeterReading(serializeMirrorMeterReading({ ...reading, Reading: undefined as never })))
      .toThrow(/Reading is required/);
  });

  it('serializes schema-ordered MirrorUsagePoint and MirrorMeterReading on the registration and update paths', () => {
    const childOrder = (xml: string, indent: string): string[] =>
      [...xml.matchAll(new RegExp(`^${indent}<(\\w+)`, 'gm'))].map((match) => match[1]);

    const registration = {
      mRID: '00112233445566778899AABBCCDDEEFF',
      description: 'Phase A-to-neutral voltage',
      roleFlags: '0049',
      serviceCategoryKind: 0,
      status: 1,
      postRate: 60,
      deviceLFDI: '1111111111111111111111111111111111111111',
      MirrorMeterReadings: [],
      MirrorMeterReadingDefinitions: [{
        mRID: 'AABBCCDDEEFF00112233445566778899',
        description: 'Phase A-to-neutral voltage',
        ReadingType: {
          uom: Uom.Voltage,
          kind: 37,
          dataQualifier: 12,
          flowDirection: 1,
          phase: 129,
          powerOfTenMultiplier: -1,
        },
      }],
    };
    const mupXml = serializeMirrorUsagePoint(registration, { schemaOrder: true });
    expect(childOrder(mupXml, '  ')).toEqual([
      'mRID', 'description', 'roleFlags', 'serviceCategoryKind', 'status', 'deviceLFDI', 'MirrorMeterReading', 'postRate',
    ]);
    expect(childOrder(mupXml, '      ')).toEqual([
      'dataQualifier', 'flowDirection', 'kind', 'phase', 'powerOfTenMultiplier', 'uom',
    ]);
    expect(parseMirrorUsagePoint(mupXml)).toEqual(registration);

    const update = {
      mRID: 'AABBCCDDEEFF00112233445566778899',
      description: 'Phase A-to-neutral voltage',
      ReadingType: registration.MirrorMeterReadingDefinitions[0].ReadingType,
      Reading: { timePeriod: { start: 1_725_000_000, duration: 0 }, value: 2397 },
    };
    const mmrXml = serializeMirrorMeterReading(update, { schemaOrder: true });
    expect(childOrder(mmrXml, '  ')).toEqual(['mRID', 'description', 'Reading', 'ReadingType']);
    expect(childOrder(mmrXml, '      ')).toEqual(['duration', 'start']);
    expect(childOrder(mmrXml, '    ')).toEqual([
      'timePeriod', 'value', 'dataQualifier', 'flowDirection', 'kind', 'phase', 'powerOfTenMultiplier', 'uom',
    ]);
    expect(parseMirrorMeterReading(mmrXml)).toEqual(update);
  });
});

it.each(['-10001', '10001', '1.5'])('rejects invalid opModFixedW %s', value => {
  expect(() => parseDERControlList(fixture('der-control-list.xml').replace('-3000', value))).toThrow(/opModFixedW/);
});

it('round trips both signed randomization limits on a control', () => {
  const [original] = parseDERControlList(fixture('der-control-list.xml')).items;
  const xml = serializeDERControl({ ...original, randomizeDuration: -10, randomizeStart: 30 }, { listItem: true });
  const list = parseDERControlList(`<DERControlList xmlns="urn:ieee:std:2030.5:ns">${xml}</DERControlList>`);
  expect(list.items[0]).toMatchObject({ randomizeDuration: -10, randomizeStart: 30 });
});
