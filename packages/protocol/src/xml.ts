import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import type {
  DERCapability,
  DERControl,
  DERControlBase,
  DERCurve,
  DefaultDERControl,
  DERControlResponse,
  DER,
  DERProgram,
  DERStatus,
  DERStatusEncoding,
  DeviceCapability,
  EndDevice,
  FunctionSetAssignments,
  MirrorMeterReading,
  MirrorMeterReadingDefinition,
  MirrorMeterReadingListPage,
  MirrorUsagePoint,
  ParsedReadingPage,
  ReadingType,
  ResponseStatus,
  Sep2List,
  StatusValue,
} from './resources.js';

const NS = 'urn:ieee:std:2030.5:ns';
export const DEFAULT_XML_MAX_BYTES = 1024 * 1024;

export interface XmlParseOptions {
  maxBytes?: number;
}

type RawRecord = Record<string, unknown>;

const builder = new XMLBuilder({
  ignoreAttributes: false,
  format: true,
  suppressEmptyNode: true,
});

// Keep all text as strings. Numeric fields are converted explicitly below so
// malformed values cannot silently become NaN and identifier-like values are
// never rounded or normalized.
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  trimValues: true,
});

function parseDocument(xml: string, options: XmlParseOptions): RawRecord {
  const maxBytes = options.maxBytes ?? DEFAULT_XML_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('XML size limit must be a positive safe integer');
  }
  if (Buffer.byteLength(xml, 'utf8') > maxBytes) {
    throw new Error(`XML document exceeds size limit of ${maxBytes} bytes`);
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new Error('XML DTD and entity declarations are not allowed');
  }

  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    throw new Error(`Malformed XML: ${validation.err.msg}`);
  }

  return parser.parse(xml) as RawRecord;
}

function parseRoot(xml: string, rootName: string, options: XmlParseOptions = {}): RawRecord {
  return documentRoot(parseDocument(xml, options), rootName);
}

function documentRoot(document: RawRecord, rootName: string): RawRecord {
  const root = asRecord(singleton(document[rootName], rootName, true), rootName);
  if (scalarString(root['@_xmlns'], 'xmlns') !== NS) {
    throw new Error(`${rootName} must use the IEEE 2030.5 XML namespace`);
  }
  return root;
}

function asRecord(value: unknown, field: string): RawRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an XML object`);
  }
  return value as RawRecord;
}

function singleton(value: unknown, field: string, required = false): unknown {
  if (Array.isArray(value)) {
    throw new Error(`${field} must be a singleton field`);
  }
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required`);
    return undefined;
  }
  return value;
}

function scalarString(value: unknown, field: string, required = false): string | undefined {
  const single = singleton(value, field, required);
  if (single === undefined) return undefined;
  if (typeof single === 'object') throw new Error(`${field} must be a scalar string`);
  const result = String(single);
  if (required && result.length === 0) throw new Error(`${field} is required`);
  return result;
}

function requiredString(parent: RawRecord, field: string): string {
  return scalarString(parent[field], field, true)!;
}

function optionalString(parent: RawRecord, field: string): string | undefined {
  return scalarString(parent[field], field);
}

function parseNumber(value: unknown, field: string, required = false): number | undefined {
  const raw = scalarString(value, field, required);
  if (raw === undefined) return undefined;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) {
    throw new Error(`${field} must be a finite number`);
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${field} must be a finite number`);
  return parsed;
}

function requiredNumber(parent: RawRecord, field: string): number {
  return parseNumber(parent[field], field, true)!;
}

function optionalNumber(parent: RawRecord, field: string): number | undefined {
  return parseNumber(parent[field], field);
}

function optionalBoolean(parent: RawRecord, field: string): boolean | undefined {
  const raw = scalarString(parent[field], field);
  if (raw === undefined) return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`${field} must be a boolean`);
}

function resourceHref(resource: RawRecord): string | undefined {
  return scalarString(resource['@_href'], 'href');
}

function resourceAttribute(resource: RawRecord, field: string): string | undefined {
  return scalarString(resource[`@_${field}`], field);
}

function linkHref(resource: RawRecord, field: string): string | undefined {
  const raw = singleton(resource[field], field);
  if (raw === undefined) return undefined;
  return scalarString(asRecord(raw, field)['@_href'], `${field}.href`, true);
}

/** For a link no existing reader depends on: an unusable one is left out instead of refusing its parent. */
function tolerantLinkHref(resource: RawRecord, field: string): string | undefined {
  try {
    return linkHref(resource, field);
  } catch {
    return undefined;
  }
}

function listItems(root: RawRecord, itemName: string): RawRecord[] {
  const raw = root[itemName];
  if (raw === undefined) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((value, index) => asRecord(value, `${itemName}[${index}]`));
}

function listMetadata(root: RawRecord, itemCount: number): Omit<Sep2List<never>, 'items'> {
  const all = parseNumber(root['@_all'] ?? root.all, 'all');
  const results = parseNumber(root['@_results'] ?? root.results, 'results') ?? itemCount;
  const pollRate = parseNumber(root.pollRate ?? root['@_pollRate'], 'pollRate');

  const links = root.Link === undefined
    ? []
    : (Array.isArray(root.Link) ? root.Link : [root.Link])
      .map((link, index) => asRecord(link, `Link[${index}]`));
  const nextLinks = links.filter((link) => scalarString(link['@_rel'], 'Link.rel') === 'next');
  if (nextLinks.length > 1) throw new Error('Link rel=next must be a singleton field');
  const nextHref = nextLinks.length === 1
    ? scalarString(nextLinks[0]['@_href'], 'Link.href', true)
    : undefined;

  return {
    all: all ?? itemCount,
    ...(all === undefined ? { allOmitted: true } : {}),
    results,
    ...(pollRate !== undefined ? { pollRate } : {}),
    ...(nextHref !== undefined ? { nextHref } : {}),
  };
}

function xmlDocument(rootName: string, value: RawRecord): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build({
    [rootName]: { '@_xmlns': NS, ...value },
  })}`;
}

export interface MirrorXmlOptions {
  /** Emit elements in IEEE 2030.5 schema sequence instead of the legacy sandbox order. */
  schemaOrder?: boolean;
}

function readingTypeInner(type: ReadingType, schemaOrder: boolean): RawRecord {
  const optional = <K extends keyof ReadingType>(key: K): RawRecord =>
    type[key] === undefined ? {} : { [key]: type[key] };
  if (schemaOrder) {
    return {
      ...optional('dataQualifier'),
      ...optional('flowDirection'),
      ...optional('kind'),
      ...optional('phase'),
      ...optional('powerOfTenMultiplier'),
      uom: type.uom,
      ...(type.mRID ? { mRID: type.mRID } : {}),
    };
  }
  return {
    ...(type.mRID ? { mRID: type.mRID } : {}),
    uom: type.uom,
    ...optional('kind'),
    ...optional('flowDirection'),
    ...optional('phase'),
    ...optional('powerOfTenMultiplier'),
    ...optional('dataQualifier'),
  };
}

export function checkedReadingValue(value: number): number {
  if (!Number.isInteger(value) || value < -(2 ** 47) || value >= 2 ** 47) {
    throw new Error('Reading.value must fit Int48');
  }
  return value;
}

function mmrInner(
  meterReading: MirrorMeterReading | MirrorMeterReadingDefinition,
  options: MirrorXmlOptions = {},
): RawRecord {
  const schemaOrder = options.schemaOrder === true;
  const reading = 'Reading' in meterReading && meterReading.Reading !== undefined ? meterReading.Reading : undefined;
  const readingRecord = reading === undefined ? {} : {
    Reading: {
      timePeriod: schemaOrder
        ? { duration: reading.timePeriod.duration, start: reading.timePeriod.start }
        : { start: reading.timePeriod.start, duration: reading.timePeriod.duration },
      value: schemaOrder ? checkedReadingValue(reading.value) : reading.value,
    },
  };
  const readingType = readingTypeInner(meterReading.ReadingType, schemaOrder);
  return {
    mRID: meterReading.mRID,
    ...(meterReading.description ? { description: meterReading.description } : {}),
    ...(schemaOrder ? { ...readingRecord, ReadingType: readingType } : { ReadingType: readingType, ...readingRecord }),
  };
}

function parseReadingType(raw: unknown): ReadingType {
  const value = asRecord(singleton(raw, 'ReadingType', true), 'ReadingType');
  const kind = optionalNumber(value, 'kind');
  const dataQualifier = optionalNumber(value, 'dataQualifier');
  const flowDirection = optionalNumber(value, 'flowDirection');
  const phase = optionalNumber(value, 'phase');
  const powerOfTenMultiplier = optionalNumber(value, 'powerOfTenMultiplier');
  const mRID = optionalString(value, 'mRID');
  return {
    uom: requiredNumber(value, 'uom') as ReadingType['uom'],
    ...(kind !== undefined ? { kind } : {}),
    ...(dataQualifier !== undefined ? { dataQualifier } : {}),
    ...(flowDirection !== undefined ? { flowDirection } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(powerOfTenMultiplier !== undefined ? { powerOfTenMultiplier } : {}),
    ...(mRID !== undefined ? { mRID } : {}),
  };
}

function parseMirrorMeterReadingDefinition(raw: RawRecord): MirrorMeterReadingDefinition {
  const description = optionalString(raw, 'description');
  return {
    mRID: requiredString(raw, 'mRID'),
    ...(description !== undefined ? { description } : {}),
    ReadingType: parseReadingType(raw.ReadingType),
  };
}

function parseMirrorMeterReadingRecord(raw: RawRecord): MirrorMeterReading {
  const reading = asRecord(singleton(raw.Reading, 'Reading', true), 'Reading');
  const timePeriod = asRecord(singleton(reading.timePeriod, 'timePeriod', true), 'timePeriod');
  const description = optionalString(raw, 'description');
  return {
    mRID: requiredString(raw, 'mRID'),
    ...(description !== undefined ? { description } : {}),
    ReadingType: parseReadingType(raw.ReadingType),
    Reading: {
      timePeriod: {
        start: requiredNumber(timePeriod, 'start'),
        duration: requiredNumber(timePeriod, 'duration'),
      },
      value: requiredNumber(reading, 'value'),
    },
  };
}

function parseMirrorUsagePointRecord(root: RawRecord): MirrorUsagePoint {
  const href = resourceHref(root);
  const description = optionalString(root, 'description');
  const roleFlags = optionalString(root, 'roleFlags');
  const serviceCategoryKind = optionalNumber(root, 'serviceCategoryKind');
  const status = optionalNumber(root, 'status');
  const postRate = optionalNumber(root, 'postRate');
  const entries = listItems(root, 'MirrorMeterReading');
  // A definition-only MirrorMeterReading has no Reading; it is kept apart so no observation is fabricated.
  const definitions = entries
    .filter((entry) => singleton(entry.Reading, 'Reading') === undefined)
    .map(parseMirrorMeterReadingDefinition);
  return {
    ...(href !== undefined ? { href } : {}),
    mRID: requiredString(root, 'mRID'),
    ...(description !== undefined ? { description } : {}),
    ...(roleFlags !== undefined ? { roleFlags } : {}),
    ...(serviceCategoryKind !== undefined ? { serviceCategoryKind } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(postRate !== undefined ? { postRate } : {}),
    deviceLFDI: requiredString(root, 'deviceLFDI'),
    MirrorMeterReadings: entries
      .filter((entry) => singleton(entry.Reading, 'Reading') !== undefined)
      .map(parseMirrorMeterReadingRecord),
    ...(definitions.length > 0 ? { MirrorMeterReadingDefinitions: definitions } : {}),
  };
}

function parseEndDeviceRecord(device: RawRecord, lFDI = requiredString(device, 'lFDI')): EndDevice {
  const href = resourceHref(device);
  const functionSetAssignmentsListLink = linkHref(device, 'FunctionSetAssignmentsListLink');
  const derListLink = linkHref(device, 'DERListLink');
  return {
    ...(href !== undefined ? { href } : {}),
    lFDI,
    ...(functionSetAssignmentsListLink !== undefined
      ? { FunctionSetAssignmentsListLink: functionSetAssignmentsListLink }
      : {}),
    ...(derListLink !== undefined ? { DERListLink: derListLink } : {}),
  };
}

export function parseDeviceCapability(
  xml: string,
  options: XmlParseOptions = {},
): DeviceCapability {
  const root = parseRoot(xml, 'DeviceCapability', options);
  const endDeviceListLink = linkHref(root, 'EndDeviceListLink');
  const mirrorUsagePointListLink = linkHref(root, 'MirrorUsagePointListLink');
  const timeLink = linkHref(root, 'TimeLink');
  return {
    pollRate: parseNumber(root.pollRate ?? root['@_pollRate'], 'pollRate', true)!,
    ...(endDeviceListLink !== undefined ? { EndDeviceListLink: endDeviceListLink } : {}),
    ...(mirrorUsagePointListLink !== undefined
      ? { MirrorUsagePointListLink: mirrorUsagePointListLink }
      : {}),
    ...(timeLink !== undefined ? { TimeLink: timeLink } : {}),
  };
}

export function parseEndDeviceList(xml: string, options: XmlParseOptions = {}): Sep2List<EndDevice> {
  const root = parseRoot(xml, 'EndDeviceList', options);
  // Keep the identity even if a malformed link makes this entry unusable.
  // A missing resource href lets inventory classification isolate that device.
  const items = listItems(root, 'EndDevice').map(device => {
    const lFDI = optionalString(device, 'lFDI') ?? '';
    try { return parseEndDeviceRecord(device, lFDI); }
    catch { return { lFDI }; }
  });
  return { ...listMetadata(root, items.length), items };
}

export function parseEndDevice(xml: string, options: XmlParseOptions = {}): EndDevice {
  return parseEndDeviceRecord(parseRoot(xml, 'EndDevice', options));
}

/** Read the POST fields separately so discovery still accepts older EndDevice records. */
export function parseEndDeviceRegistration(xml: string, options: XmlParseOptions = {}) {
  const root = parseRoot(xml, 'EndDevice', options);
  return {
    ...parseEndDeviceRecord(root),
    sFDI: optionalString(root, 'sFDI'),
    changedTime: optionalString(root, 'changedTime'),
  };
}

/** IEEE 2030.5-2018 §6.3.3. Nine hex digits and the checked result both fit exactly in a Number. */
export function sfdiFromLfdi(lFDI: string): number {
  if (!/^[0-9a-f]{40}$/i.test(lFDI)) throw new Error('lFDI must be 40 hexadecimal characters');
  const prefix = Number.parseInt(lFDI.slice(0, 9), 16);
  let sum = 0;
  for (const digit of String(prefix)) sum += Number(digit);
  return prefix * 10 + (10 - sum % 10) % 10;
}

export function serializeEndDevice(device: Pick<EndDevice, 'lFDI'>): string {
  // AbstractDevice fields precede EndDevice fields. The server manages optional enabled.
  return xmlDocument('EndDevice', {
    lFDI: device.lFDI,
    sFDI: sfdiFromLfdi(device.lFDI),
    changedTime: Math.floor(Date.now() / 1_000),
  });
}

export function parseFunctionSetAssignmentsList(
  xml: string,
  options: XmlParseOptions = {},
): Sep2List<FunctionSetAssignments> {
  const root = parseRoot(xml, 'FunctionSetAssignmentsList', options);
  const items = listItems(root, 'FunctionSetAssignments').map((assignment) => {
    const href = resourceHref(assignment);
    const derProgramListLink = linkHref(assignment, 'DERProgramListLink');
    return {
      ...(href !== undefined ? { href } : {}),
      mRID: requiredString(assignment, 'mRID'),
      ...(derProgramListLink !== undefined ? { DERProgramListLink: derProgramListLink } : {}),
    };
  });
  return { ...listMetadata(root, items.length), items };
}

export function parseDERProgramList(
  xml: string,
  options: XmlParseOptions = {},
): Sep2List<DERProgram> {
  const root = parseRoot(xml, 'DERProgramList', options);
  const items = listItems(root, 'DERProgram').map((program) => {
    const href = resourceHref(program);
    const derControlListLink = linkHref(program, 'DERControlListLink');
    const defaultLink = linkHref(program, 'DefaultDERControlLink');
    // Program lists were readable whatever this link held, so it must not refuse them now.
    const derCurveListLink = tolerantLinkHref(program, 'DERCurveListLink');
    return {
      ...(href !== undefined ? { href } : {}),
      mRID: requiredString(program, 'mRID'),
      primacy: requiredNumber(program, 'primacy'),
      ...(defaultLink !== undefined ? { DefaultDERControlLink: defaultLink } : {}),
      ...(derControlListLink !== undefined ? { DERControlListLink: derControlListLink } : {}),
      ...(derCurveListLink !== undefined ? { DERCurveListLink: derCurveListLink } : {}),
    };
  });
  return { ...listMetadata(root, items.length), items };
}

function parseControlBase(control: RawRecord): DERControlBase {
  const raw = singleton(control.DERControlBase, 'DERControlBase', true);
  const base = raw === '' ? {} : asRecord(raw, 'DERControlBase');
  const opModConnect = optionalBoolean(base, 'opModConnect');
  const opModMaxLimW = optionalNumber(base, 'opModMaxLimW');
  const fixed = optionalString(base, 'opModFixedW');
  if (fixed !== undefined && (!/^[+-]?\d+$/.test(fixed) || Math.abs(Number(fixed)) > 10_000)) {
    throw new Error('opModFixedW must be an integer within -10000..10000');
  }
  const opModFixedW = fixed === undefined ? undefined : Number(fixed);
  const opModVoltVar = linkHref(base, 'opModVoltVar');
  const opModVoltWatt = linkHref(base, 'opModVoltWatt');
  const result: DERControlBase = {
    ...(opModConnect !== undefined ? { opModConnect } : {}),
    ...(opModMaxLimW !== undefined ? { opModMaxLimW } : {}),
    ...(opModFixedW !== undefined ? { opModFixedW } : {}),
    ...(opModVoltVar !== undefined ? { opModVoltVar } : {}),
    ...(opModVoltWatt !== undefined ? { opModVoltWatt } : {}),
  };
  if (base.opModFixedPFInjectW !== undefined) {
    const pf = asRecord(singleton(base.opModFixedPFInjectW, 'opModFixedPFInjectW'), 'opModFixedPFInjectW');
    const excitation = optionalBoolean(pf, 'excitation');
    if (excitation === undefined) throw new Error('excitation is required');
    result.opModFixedPFInjectW = {
      displacement: requiredNumber(pf, 'displacement'), excitation, multiplier: requiredNumber(pf, 'multiplier'),
    };
  }
  return result;
}

function controlBaseInner(base: DERControlBase): RawRecord {
  const pf = base.opModFixedPFInjectW;
  return {
    opModConnect: base.opModConnect,
    opModFixedPFInjectW: pf && { displacement: pf.displacement, excitation: pf.excitation, multiplier: pf.multiplier },
    opModFixedW: base.opModFixedW,
    opModMaxLimW: base.opModMaxLimW,
    opModVoltVar: base.opModVoltVar && { '@_href': base.opModVoltVar },
    opModVoltWatt: base.opModVoltWatt && { '@_href': base.opModVoltWatt },
  };
}

export function serializeDERControl(control: DERControl, options: { listItem?: boolean } = {}): string {
  const value = {
    '@_href': control.href, '@_replyTo': control.replyTo, '@_responseRequired': control.responseRequired,
    mRID: control.mRID,
    creationTime: control.creationTime,
    EventStatus: {
      currentStatus: control.EventStatus.currentStatus,
      dateTime: control.EventStatus.dateTime,
      potentiallySuperseded: control.EventStatus.potentiallySuperseded,
      potentiallySupersededTime: control.EventStatus.potentiallySupersededTime,
    },
    interval: { duration: control.interval.duration, start: control.interval.start },
    randomizeDuration: control.randomizeDuration,
    randomizeStart: control.randomizeStart,
    DERControlBase: controlBaseInner(control.DERControlBase),
  };
  return options.listItem ? builder.build({ DERControl: value }) : xmlDocument('DERControl', value);
}

export function serializeDefaultDERControl(control: DefaultDERControl): string {
  return xmlDocument('DefaultDERControl', {
    '@_href': control.href, mRID: control.mRID, DERControlBase: controlBaseInner(control.DERControlBase),
  });
}

export function parseDefaultDERControl(xml: string, options: XmlParseOptions = {}): DefaultDERControl {
  const root = parseRoot(xml, 'DefaultDERControl', options);
  return { href: resourceHref(root), mRID: requiredString(root, 'mRID'), DERControlBase: parseControlBase(root) };
}

export function serializeDERCurve(curve: DERCurve): string {
  return xmlDocument('DERCurve', {
    '@_href': curve.href, mRID: curve.mRID,
    autonomousVRefEnable: curve.autonomousVRefEnable, autonomousVRefTimeConstant: curve.autonomousVRefTimeConstant,
    creationTime: curve.creationTime,
    CurveData: curve.CurveData.map(({ xvalue, yvalue }) => ({ xvalue, yvalue })),
    curveType: curve.curveType, openLoopTms: curve.openLoopTms,
    xMultiplier: curve.xMultiplier, yMultiplier: curve.yMultiplier, yRefType: curve.yRefType,
  });
}

function parseDERCurveRecord(root: RawRecord): DERCurve {
  const points = listItems(root, 'CurveData');
  if (points.length < 1 || points.length > 10) throw new Error('DERCurve requires 1..10 CurveData points');
  return {
    href: resourceHref(root), mRID: requiredString(root, 'mRID'), creationTime: requiredNumber(root, 'creationTime'),
    autonomousVRefEnable: optionalBoolean(root, 'autonomousVRefEnable'),
    autonomousVRefTimeConstant: optionalNumber(root, 'autonomousVRefTimeConstant'),
    openLoopTms: optionalNumber(root, 'openLoopTms'),
    CurveData: points.map(point => ({ xvalue: requiredNumber(point, 'xvalue'), yvalue: requiredNumber(point, 'yvalue') })),
    curveType: requiredNumber(root, 'curveType'), xMultiplier: requiredNumber(root, 'xMultiplier'),
    yMultiplier: requiredNumber(root, 'yMultiplier'), yRefType: requiredNumber(root, 'yRefType'),
  };
}

export function parseDERCurve(xml: string, options: XmlParseOptions = {}): DERCurve {
  return parseDERCurveRecord(parseRoot(xml, 'DERCurve', options));
}

/** One page of a DERCurveList. Each DERCurve is read as `parseDERCurve` reads a single one. */
export function parseDERCurveList(xml: string, options: XmlParseOptions = {}): Sep2List<DERCurve> {
  const root = parseRoot(xml, 'DERCurveList', options);
  const items = listItems(root, 'DERCurve').map(parseDERCurveRecord);
  return { ...listMetadata(root, items.length), items };
}

export function parseDERControlList(
  xml: string,
  options: XmlParseOptions = {},
): Sep2List<DERControl> {
  const root = parseRoot(xml, 'DERControlList', options);
  const items = listItems(root, 'DERControl').map((control) => {
    const mRID = requiredString(control, 'mRID');
    const creationTime = requiredNumber(control, 'creationTime');
    const eventStatus = asRecord(singleton(control.EventStatus, 'EventStatus', true), 'EventStatus');
    const interval = asRecord(singleton(control.interval, 'interval', true), 'interval');
    const href = resourceHref(control);
    const replyTo = resourceAttribute(control, 'replyTo');
    const rawResponseRequired = resourceAttribute(control, 'responseRequired') ?? '00';
    if (!/^[0-9a-fA-F]{2}$/.test(rawResponseRequired)) {
      throw new Error('responseRequired must be a one-byte hexadecimal value');
    }
    const responseRequired = rawResponseRequired.toLowerCase();
    const randomizeDuration = optionalNumber(control, 'randomizeDuration');
    const randomizeStart = optionalNumber(control, 'randomizeStart');
    const eventDateTime = optionalNumber(eventStatus, 'dateTime');
    const potentiallySuperseded = optionalBoolean(eventStatus, 'potentiallySuperseded');
    const potentiallySupersededTime = optionalNumber(eventStatus, 'potentiallySupersededTime');
    return {
      ...(href !== undefined ? { href } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
      responseRequired,
      mRID,
      creationTime,
      EventStatus: {
        currentStatus: requiredNumber(eventStatus, 'currentStatus'),
        ...(eventDateTime !== undefined ? { dateTime: eventDateTime } : {}),
        ...(potentiallySuperseded !== undefined ? { potentiallySuperseded } : {}),
        ...(potentiallySupersededTime !== undefined ? { potentiallySupersededTime } : {}),
      },
      interval: {
        start: requiredNumber(interval, 'start'),
        duration: requiredNumber(interval, 'duration'),
      },
      ...(randomizeDuration !== undefined ? { randomizeDuration } : {}),
      ...(randomizeStart !== undefined ? { randomizeStart } : {}),
      DERControlBase: parseControlBase(control),
    };
  });
  return { ...listMetadata(root, items.length), items };
}

export function serializeDERControlResponse(response: DERControlResponse): string {
  return xmlDocument('DERControlResponse', {
    createdDateTime: response.createdDateTime,
    endDeviceLFDI: response.endDeviceLFDI,
    status: response.status,
    subject: response.subject,
  });
}

export function parseDERControlResponse(
  xml: string,
  options: XmlParseOptions = {},
): DERControlResponse {
  const root = parseRoot(xml, 'DERControlResponse', options);
  const status = requiredNumber(root, 'status');
  if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 252, 253, 254].includes(status)) {
    throw new Error('status is not a supported ResponseStatus');
  }
  return {
    createdDateTime: requiredNumber(root, 'createdDateTime'),
    endDeviceLFDI: requiredString(root, 'endDeviceLFDI'),
    status: status as ResponseStatus,
    subject: requiredString(root, 'subject'),
  };
}

export function serializeMirrorMeterReading(
  meterReading: MirrorMeterReading,
  options: MirrorXmlOptions = {},
): string {
  return xmlDocument('MirrorMeterReading', mmrInner(meterReading, options));
}

/** Parses one MirrorMeterReading that carries a Reading. */
export function parseMirrorMeterReading(xml: string, options: XmlParseOptions = {}): MirrorMeterReading {
  return parseMirrorMeterReadingRecord(parseRoot(xml, 'MirrorMeterReading', options));
}

/** Preserve the complete ReadingType and interval for each entry in a mirror update. */
export function parseMirrorReadingUpdate(xml: string, options: XmlParseOptions = {}): MirrorMeterReading[] {
  const document = parseDocument(xml, options);
  let entries: RawRecord[];
  if (document.MirrorMeterReadingList === undefined) {
    entries = [documentRoot(document, 'MirrorMeterReading')];
  } else {
    const root = documentRoot(document, 'MirrorMeterReadingList');
    entries = listItems(root, 'MirrorMeterReading');
    const { results } = listMetadata(root, entries.length);
    if (!entries.length || results !== entries.length) throw new Error('invalid MirrorMeterReadingList count');
  }
  return entries.map(entry => {
    const reading = parseMirrorMeterReadingRecord(entry);
    checkedReadingValue(reading.Reading.value);
    return reading;
  });
}

/** Canonical batch form (IEEE 2030.5 section 10.11.3(d)): one interval per POST. */
export function serializeMirrorMeterReadingList(items: MirrorMeterReading[]): string {
  return xmlDocument('MirrorMeterReadingList', {
    '@_all': items.length,
    '@_results': items.length,
    MirrorMeterReading: items.map((item) => mmrInner(item)),
  });
}

export function serializeMirrorUsagePoint(
  usagePoint: MirrorUsagePoint,
  options: MirrorXmlOptions = {},
): string {
  const schemaOrder = options.schemaOrder === true;
  const baseFields = {
    ...(usagePoint.roleFlags !== undefined ? { roleFlags: usagePoint.roleFlags } : {}),
    ...(usagePoint.serviceCategoryKind !== undefined ? { serviceCategoryKind: usagePoint.serviceCategoryKind } : {}),
    ...(usagePoint.status !== undefined ? { status: usagePoint.status } : {}),
  };
  const postRate = usagePoint.postRate !== undefined ? { postRate: usagePoint.postRate } : {};
  const readings = [
    ...usagePoint.MirrorMeterReadings,
    ...(usagePoint.MirrorMeterReadingDefinitions ?? []),
  ].map((item) => mmrInner(item, options));
  return xmlDocument('MirrorUsagePoint', {
    mRID: usagePoint.mRID,
    ...(usagePoint.description ? { description: usagePoint.description } : {}),
    ...(schemaOrder ? baseFields : postRate),
    ...(schemaOrder ? {} : baseFields),
    deviceLFDI: usagePoint.deviceLFDI,
    MirrorMeterReading: readings,
    ...(schemaOrder ? postRate : {}),
  });
}

export function parseMirrorUsagePoint(
  xml: string,
  options: XmlParseOptions = {},
): MirrorUsagePoint {
  return parseMirrorUsagePointRecord(parseRoot(xml, 'MirrorUsagePoint', options));
}

export function parseMirrorUsagePointList(
  xml: string,
  options: XmlParseOptions = {},
): Sep2List<MirrorUsagePoint> {
  const root = parseRoot(xml, 'MirrorUsagePointList', options);
  const items = listItems(root, 'MirrorUsagePoint').map(parseMirrorUsagePointRecord);
  return { ...listMetadata(root, items.length), items };
}

export function parseDERList(xml: string, options: XmlParseOptions = {}): Sep2List<DER> {
  const root = parseRoot(xml, 'DERList', options);
  const items = listItems(root, 'DER').map((der) => {
    const href = resourceHref(der);
    const derStatusLink = linkHref(der, 'DERStatusLink');
    const derCapabilityLink = linkHref(der, 'DERCapabilityLink');
    return {
      ...(href !== undefined ? { href } : {}),
      ...(derStatusLink !== undefined ? { DERStatusLink: derStatusLink } : {}),
      ...(derCapabilityLink !== undefined ? { DERCapabilityLink: derCapabilityLink } : {}),
    };
  });
  return { ...listMetadata(root, items.length), items };
}

export interface DERStatusXmlOptions {
  /** Defaults to `legacy`, the sandbox's original document. */
  encoding?: DERStatusEncoding;
}

/** IEEE 2030.5 xs:hexBinary text for an unsigned integer of `octets` bytes. */
function hexBinary(value: number, octets: number, field: string): string {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (8 * octets)) {
    throw new Error(`${field} must be an integer that fits HexBinary${8 * octets}`);
  }
  return value.toString(16).toUpperCase().padStart(2 * octets, '0');
}

function parseHexBinary(value: unknown, field: string, octets: number): number {
  const raw = scalarString(value, field, true)!;
  if (!new RegExp(`^[0-9A-Fa-f]{1,${2 * octets}}$`).test(raw)) {
    throw new Error(`${field} must be HexBinary${8 * octets}`);
  }
  return Number.parseInt(raw, 16);
}

function validateStandardStatus(status: DERStatus): void {
  if (!Number.isSafeInteger(status.readingTime)) throw new Error('readingTime is required and must be an integer');
  for (const field of [
    'genConnectStatus', 'inverterStatus', 'localControlModeStatus', 'manufacturerStatus',
    'operationalModeStatus', 'stateOfChargeStatus', 'storageModeStatus', 'storConnectStatus',
  ] as const) {
    const element = status[field];
    if (element === undefined) continue;
    if (!Number.isSafeInteger(element.dateTime)) throw new Error(`${field}.dateTime is required and must be an integer`);
    if (field === 'genConnectStatus' || field === 'storConnectStatus') continue;
    const { value } = element;
    if (field === 'manufacturerStatus') {
      if (typeof value !== 'string' || [...value].length > 6) throw new Error(`${field}.value must be String6`);
    } else {
      const max = field === 'stateOfChargeStatus' ? 10000 : 255;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
        throw new Error(`${field}.value must be an integer between 0 and ${max}`);
      }
    }
  }
}

function statusElement<T>(status: StatusValue<T>, value: unknown = status.value): RawRecord {
  return { ...(status.dateTime !== undefined ? { dateTime: status.dateTime } : {}), value };
}

/**
 * Serializes DERStatus. `standard` emits the IEEE 2030.5-2018 sequence (alarmStatus, genConnectStatus,
 * inverterStatus, localControlModeStatus, manufacturerStatus, operationalModeStatus, readingTime,
 * stateOfChargeStatus, storageModeStatus, storConnectStatus) with HexBinary32 alarm and HexBinary8
 * connect status values. `legacy` keeps the original document byte for byte and appends newer fields.
 */
export function serializeDERStatus(status: DERStatus, options: DERStatusXmlOptions = {}): string {
  const optional = (field: keyof DERStatus, element: () => unknown): RawRecord =>
    status[field] === undefined ? {} : { [field]: element() };
  const newer = {
    ...optional('inverterStatus', () => statusElement(status.inverterStatus!)),
    ...optional('localControlModeStatus', () => statusElement(status.localControlModeStatus!)),
    ...optional('manufacturerStatus', () => statusElement(status.manufacturerStatus!)),
  };
  if (options.encoding === 'standard') {
    validateStandardStatus(status);
    const connect = (field: 'genConnectStatus' | 'storConnectStatus') => optional(field, () =>
      statusElement(status[field]!, hexBinary(status[field]!.value, 1, `${field}.value`)));
    return xmlDocument('DERStatus', {
      ...optional('alarmStatus', () => hexBinary(status.alarmStatus!.value, 4, 'alarmStatus')),
      ...connect('genConnectStatus'),
      ...newer,
      ...optional('operationalModeStatus', () => statusElement(status.operationalModeStatus!)),
      readingTime: status.readingTime,
      ...optional('stateOfChargeStatus', () => statusElement(status.stateOfChargeStatus!)),
      ...optional('storageModeStatus', () => statusElement(status.storageModeStatus!)),
      ...connect('storConnectStatus'),
    });
  }
  return xmlDocument('DERStatus', {
    readingTime: status.readingTime,
    ...optional('operationalModeStatus', () => statusElement(status.operationalModeStatus!)),
    ...optional('genConnectStatus', () => statusElement(status.genConnectStatus!)),
    ...optional('alarmStatus', () => ({ value: status.alarmStatus!.value })),
    ...optional('stateOfChargeStatus', () => statusElement(status.stateOfChargeStatus!)),
    ...optional('storConnectStatus', () => statusElement(status.storConnectStatus!)),
    ...newer,
    ...optional('storageModeStatus', () => statusElement(status.storageModeStatus!)),
  });
}

function optionalStatusValue(root: RawRecord, field: string, hexOctets?: number): StatusValue | undefined {
  const raw = singleton(root[field], field);
  if (raw === undefined) return undefined;
  const record = asRecord(raw, field);
  const dateTime = optionalNumber(record, 'dateTime');
  return {
    ...(dateTime !== undefined ? { dateTime } : {}),
    value: hexOctets === undefined ? requiredNumber(record, 'value') : parseHexBinary(record.value, `${field}.value`, hexOctets),
  };
}

function optionalStringStatusValue(root: RawRecord, field: string): StatusValue<string> | undefined {
  const raw = singleton(root[field], field);
  if (raw === undefined) return undefined;
  const record = asRecord(raw, field);
  const dateTime = optionalNumber(record, 'dateTime');
  const value = singleton(record.value, `${field}.value`, true);
  if (typeof value === 'object') throw new Error(`${field}.value must be a scalar string`);
  return { ...(dateTime !== undefined ? { dateTime } : {}), value: String(value) };
}

/** The standard alarmStatus is a bare HexBinary32; the legacy form wraps a decimal in `value`. */
function optionalAlarmStatus(root: RawRecord): { value: number } | undefined {
  const raw = singleton(root.alarmStatus, 'alarmStatus');
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object') return { value: parseHexBinary(raw, 'alarmStatus', 4) };
  return { value: requiredNumber(asRecord(raw, 'alarmStatus'), 'value') };
}

export function parseDERStatus(xml: string, options: XmlParseOptions & DERStatusXmlOptions = {}): DERStatus {
  const root = parseRoot(xml, 'DERStatus', options);
  const connectOctets = options.encoding === 'standard' ? 1 : undefined;
  const fields = {
    operationalModeStatus: optionalStatusValue(root, 'operationalModeStatus'),
    genConnectStatus: optionalStatusValue(root, 'genConnectStatus', connectOctets),
    alarmStatus: optionalAlarmStatus(root),
    stateOfChargeStatus: optionalStatusValue(root, 'stateOfChargeStatus'),
    storConnectStatus: optionalStatusValue(root, 'storConnectStatus', connectOctets),
    inverterStatus: optionalStatusValue(root, 'inverterStatus'),
    localControlModeStatus: optionalStatusValue(root, 'localControlModeStatus'),
    manufacturerStatus: optionalStringStatusValue(root, 'manufacturerStatus'),
    storageModeStatus: optionalStatusValue(root, 'storageModeStatus'),
  };
  const status: DERStatus = { readingTime: requiredNumber(root, 'readingTime') };
  for (const [field, value] of Object.entries(fields)) {
    if (value !== undefined) Object.assign(status, { [field]: value });
  }
  return status;
}

export function serializeDERCapability(capability: DERCapability): string {
  return xmlDocument('DERCapability', {
    ...(capability.rtgMaxW !== undefined ? { rtgMaxW: capability.rtgMaxW } : {}),
    ...(capability.rtgMaxWh !== undefined ? { rtgMaxWh: capability.rtgMaxWh } : {}),
    ...(capability.rtgMaxAh !== undefined ? { rtgMaxAh: capability.rtgMaxAh } : {}),
    ...(capability.rtgMaxChargeRateW !== undefined
      ? { rtgMaxChargeRateW: capability.rtgMaxChargeRateW }
      : {}),
    ...(capability.rtgMaxDischargeRateW !== undefined
      ? { rtgMaxDischargeRateW: capability.rtgMaxDischargeRateW }
      : {}),
  });
}

export function parseDERCapability(
  xml: string,
  options: XmlParseOptions = {},
): DERCapability {
  const root = parseRoot(xml, 'DERCapability', options);
  const rtgMaxW = optionalNumber(root, 'rtgMaxW');
  const rtgMaxWh = optionalNumber(root, 'rtgMaxWh');
  const rtgMaxAh = optionalNumber(root, 'rtgMaxAh');
  const rtgMaxChargeRateW = optionalNumber(root, 'rtgMaxChargeRateW');
  const rtgMaxDischargeRateW = optionalNumber(root, 'rtgMaxDischargeRateW');
  return {
    ...(rtgMaxW !== undefined ? { rtgMaxW } : {}),
    ...(rtgMaxWh !== undefined ? { rtgMaxWh } : {}),
    ...(rtgMaxAh !== undefined ? { rtgMaxAh } : {}),
    ...(rtgMaxChargeRateW !== undefined ? { rtgMaxChargeRateW } : {}),
    ...(rtgMaxDischargeRateW !== undefined ? { rtgMaxDischargeRateW } : {}),
  };
}

/** A read response page with list metadata and an optional next link. */
export function serializeMirrorMeterReadingListPage(page: MirrorMeterReadingListPage): string {
  return xmlDocument('MirrorMeterReadingList', {
    '@_all': page.all,
    '@_results': page.results,
    ...(page.nextHref ? { Link: { '@_rel': 'next', '@_href': page.nextHref } } : {}),
    MirrorMeterReading: page.items.map((item) => mmrInner(item)),
  });
}

export function parseMirrorMeterReadingList(
  xml: string,
  options: XmlParseOptions = {},
): ParsedReadingPage {
  const root = parseRoot(xml, 'MirrorMeterReadingList', options);
  const meterReadings = listItems(root, 'MirrorMeterReading').map(parseMirrorMeterReadingRecord);
  const metadata = listMetadata(root, meterReadings.length);
  return {
    readings: meterReadings.map((meterReading) => ({
      mRID: meterReading.mRID,
      ...(meterReading.description !== undefined ? { description: meterReading.description } : {}),
      uom: meterReading.ReadingType.uom,
      ...(meterReading.ReadingType.mRID !== undefined
        ? { convention: meterReading.ReadingType.mRID }
        : {}),
      value: meterReading.Reading.value,
      start: meterReading.Reading.timePeriod.start,
    })),
    all: metadata.all,
    results: metadata.results,
    ...(metadata.nextHref !== undefined ? { nextHref: metadata.nextHref } : {}),
  };
}

/** Optional discovery data, independent of the control and enrollment models. */
export function subscriptionData(xml: string) {
  const document = parseDocument(xml, {});
  const name = Object.keys(document).find(key => !key.startsWith('?'))!;
  const root = documentRoot(document, name);
  const describe = (node: RawRecord, type: string) => ({
    type, href: resourceHref(node), marked: /^\+?0*[13]$/.test(resourceAttribute(node, 'subscribable') ?? ''),
    all: optionalNumber(node, '@_all'), lfdi: optionalString(node, 'lFDI')?.toLowerCase(),
    sfdi: optionalString(node, 'sFDI'), list: linkHref(node, 'SubscriptionListLink'),
  });
  const item = name.slice(0, -4);
  return [describe(root, name), ...(/^(EndDevice|FunctionSetAssignments|DERProgram)List$/.test(name)
    ? listItems(root, item).map(node => describe(node, item)) : [])];
}

export function subscriptionOwner(xml: string) {
  const node = parseRoot(xml, 'Subscription');
  return { href: requiredString(node, '@_href'), callback: requiredString(node, 'notificationURI'), resource: optionalString(node, 'subscribedResource') };
}

const member = (node: RawRecord) => ({
    href: requiredString(node, '@_href'), resource: requiredString(node, 'subscribedResource'),
    callback: requiredString(node, 'notificationURI'), limit: requiredNumber(node, 'limit'),
    encoding: requiredNumber(node, 'encoding'), level: requiredString(node, 'level'), conditional: node.Condition !== undefined,
});
export const parseSubscription = (xml: string) => member(parseRoot(xml, 'Subscription'));

export function parseSubscriptions(xml: string) {
  const root = parseRoot(xml, 'SubscriptionList');
  const items = listItems(root, 'Subscription').map(member);
  return { href: requiredString(root, '@_href'), all: requiredNumber(root, '@_all'), results: requiredNumber(root, '@_results'), items };
}

export function serializeSubscription(resource: string, limit: number, callback: string) {
  return xmlDocument('Subscription', { subscribedResource: resource, encoding: 0, level: '+S1', limit, notificationURI: callback });
}
