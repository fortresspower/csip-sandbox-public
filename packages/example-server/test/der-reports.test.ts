import { expect, expectTypeOf, it } from 'vitest';
import request from 'supertest';
import { serializeDERCapability } from '@fortress-csip/protocol';
import type { DerStatusRecord } from '../src/index.js';
import { makePartnerApp } from '../src/partner-app.js';
import { MemoryPartnerPersistence } from '../src/persistence/memory.js';
import { derReports } from '../src/der-reports.js';

const ns = 'urn:ieee:std:2030.5:ns';
const watts = '<multiplier>0</multiplier><value>1</value>';
const capability = (fields: string) => `<DERCapability xmlns="${ns}"><modesSupported>01</modesSupported>`
  + `<rtgMaxW>${watts}</rtgMaxW>${fields}<type>1</type></DERCapability>`;
const settings = (fields: string, delays = '') => `<DERSettings xmlns="${ns}">${delays}<setGradW>1</setGradW>`
  + `<setMaxW>${watts}</setMaxW>${fields}<updatedTime>1</updatedTime></DERSettings>`;
const validateCapability = derReports.find(report => report.path === 'capability')!.validate;
const validateSettings = derReports.find(report => report.path === 'settings')!.validate;

it.each([
  ['rtgMinPFOverExcited', 0], ['rtgOverExcitedPF', 0], ['setMinPFOverExcited', 0],
  ['rtgMinPFUnderExcited', -32768], ['rtgUnderExcitedPF', -32768], ['setMinPFUnderExcited', -32768],
] as const)('checks displacement limits for %s', (field, minimum) => {
  const check = (value: number) => {
    const factor = `<${field}><displacement>${value}</displacement><multiplier>-3</multiplier></${field}>`;
    if (field.startsWith('rtg')) validateCapability(capability(factor));
    else validateSettings(settings(factor));
  };
  check(minimum);
  check(65535);
  expect(() => check(minimum - 1)).toThrow('displacement');
  expect(() => check(65536)).toThrow('displacement');
});

it('checks unsigned 32-bit settings delays and ramp time in sequence', () => {
  const delays = '<setESDelay>65536</setESDelay><setESRampTms>4294967295</setESRampTms>'
    + '<setESRandomDelay>65536</setESRandomDelay>';
  validateSettings(settings('', delays));
  expect(() => validateSettings(settings('', delays.replace('4294967295', '4294967296')))).toThrow('setESRampTms');
});

it('checks reactive susceptance and nominal voltage as unsigned quantities', () => {
  const fields = `<rtgReactiveSusceptance>${watts}</rtgReactiveSusceptance><rtgVNom>${watts}</rtgVNom>`;
  validateCapability(capability(fields.replaceAll('<value>1', '<value>65535')));
  expect(() => validateCapability(capability(fields.replace('<value>1', '<value>-1')))).toThrow('rtgReactiveSusceptance');
});

it('uses the shared text decoder for report charsets and byte order marks', async () => {
  const { app, domain } = makePartnerApp({ persistence: new MemoryPartnerPersistence(), resolveConnection: () => 'a' });
  await domain.createConnection('a', 'a'.repeat(40));
  const { device } = await domain.registerDevice('a', '1'.repeat(40));
  const base = `/sep2/r/${device.token}`;
  for (const { path } of derReports) {
    await request(app).put(`${base}/${path}`).set('Content-Type', 'application/sep+xml; charset=unknown')
      .send(capability('')).expect(415);
  }
  await request(app).put(`${base}/capability`).type('application/sep+xml').send('\uFEFF' + capability('')).expect(204);
  await request(app).get(`${base}/capability`).expect(200, capability(''));
});

it('ignores foreign extensions when classifying capability ratings', () => {
  const note = '<v:note xmlns:v="urn:example">extra</v:note>';
  const wrap = (body: string) => `<DERCapability xmlns="${ns}">${body}</DERCapability>`;
  validateCapability(wrap(note + '<rtgMaxW>10</rtgMaxW>'));
  validateCapability(capability(note));
  expect(() => validateCapability(wrap(note))).toThrow('modesSupported');
  expect(() => validateCapability(wrap('10'))).toThrow('DERCapability');
});

it('accepts the empty client capability but requires all standard fields for structured ratings', () => {
  validateCapability(serializeDERCapability({}));
  expect(() => validateCapability(`<DERCapability xmlns="${ns}"><rtgMaxW>${watts}</rtgMaxW></DERCapability>`))
    .toThrow('modesSupported');
});

it('exports the status record with its original discriminator', () => {
  expectTypeOf<DerStatusRecord['recordType']>().toEqualTypeOf<'der-status'>();
});

it('limits both reserve percentages to 0 through 10000', () => {
  const validate = derReports.find(report => report.path === 'availability')!.validate;
  for (const field of ['reservePercent', 'reserveChargePercent']) {
    const check = (value: number) => validate(`<DERAvailability xmlns="${ns}"><readingTime>1</readingTime>`
      + `<${field}>${value}</${field}></DERAvailability>`);
    check(0);
    check(10000);
    expect(() => check(-1)).toThrow(field);
    expect(() => check(10001)).toThrow(field);
  }
});
