import { Router, type Request, type Response } from 'express';
import {
  parseDERCapability,
  parseDERControlResponse,
  parseDERStatus,
  parseEndDeviceRegistration,
  parseMirrorMeterReading,
  parseMirrorUsagePoint,
  sfdiFromLfdi,
  serializeDefaultDERControl,
  serializeDERControl,
  serializeDERCurve,
  type DERControl,
  type DERControlBase,
  type ReadingType,
} from '@fortress-csip/protocol';
import { PartnerDomain, belongsToProgram, isLegacyProgram, opaqueToken } from './partner-domain.js';
import type { ControlRecord, DeviceRecord, MirrorRecord, ProgramRecord, StoredSetting } from './persistence/port.js';

/** postRate advertised on client-registered MirrorUsagePoints. */
const REGISTERED_MIRROR_POST_RATE = 60;

const NS = 'urn:ieee:std:2030.5:ns';
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 500;

export type ConnectionResolver = (request: Request) => string | undefined | Promise<string | undefined>;

export function partnerCsipRouter(domain: PartnerDomain, resolveConnection: ConnectionResolver): Router {
  const router = Router();

  router.get('/capability', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const token = opaqueToken('connection', connectionId, connectionId);
    sendXml(response, document('DeviceCapability', [
      `<EndDeviceListLink href="/sep2/r/${token}/devices"/>`,
      `<MirrorUsagePointListLink href="/sep2/r/${token}/usage-points"/>`,
      `<TimeLink href="/sep2/time"/>`,
    ], ' pollRate="30"'));
  }));

  router.get('/time', route(async (request, response) => {
    await requireConnection(domain, resolveConnection, request);
    const now = Math.floor(Date.now() / 1_000);
    sendXml(response, document('Time', [`<currentTime>${now}</currentTime>`, '<tzOffset>0</tzOffset>']));
  }));

  router.get('/r/:connectionToken/devices', route(async (request, response) => {
    const connectionId = await requireConnectionToken(domain, resolveConnection, request);
    const devices = await domain.devices(connectionId);
    sendXml(response, listDocument(request, 'EndDeviceList', devices.map((device) => endDeviceXml(device)), 30));
  }));

  router.post('/r/:connectionToken/devices', route(async (request, response) => {
    const connectionId = await requireConnectionToken(domain, resolveConnection, request);
    const parsed = parseXml('EndDevice', () => parseEndDeviceRegistration(bodyText(request)));
    if (!/^[0-9a-f]{40}$/.test(parsed.lFDI)) {
      throw httpError(422, 'EndDevice LFDI must be 40 lowercase hexadecimal characters');
    }
    const refuse = (reason: string) => {
      response.status(400).type('text/plain').send(reason);
    };
    if (!parsed.sFDI) return refuse('sFDI is required.');
    if (!parsed.changedTime) return refuse('changedTime is required.');
    if (!/^\+?\d+$/.test(parsed.sFDI) || Number(parsed.sFDI) !== sfdiFromLfdi(parsed.lFDI)) {
      return refuse('sFDI does not match lFDI.');
    }
    if (!/^[+-]?\d+$/.test(parsed.changedTime)) return refuse('changedTime must be an integer.');
    const time = BigInt(parsed.changedTime);
    if (BigInt.asIntN(64, time) !== time) return refuse('changedTime is outside the signed 64-bit range.');
    const { device, created } = await domain.registerDevice(connectionId, parsed.lFDI);
    response.setHeader('Location', deviceHref(device));
    response.status(created ? 201 : 200).end();
  }));

  router.get('/r/:deviceToken/device', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    sendXml(response, document('EndDevice', [endDeviceXml(device, false)]));
  }));

  router.delete('/r/:deviceToken/device', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    await domain.deleteDevice(connectionId, device.lFDI);
    response.status(204).end();
  }));

  router.get('/r/:deviceToken/assignments', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const items = device.assignedProgramIds.length === 0 ? [] : [
      `<FunctionSetAssignments href="/sep2/r/${device.token}/assignment"><mRID>fsa-${device.token}</mRID>`
        + `<DERProgramListLink href="/sep2/r/${device.token}/programs"/></FunctionSetAssignments>`,
    ];
    sendXml(response, listDocument(request, 'FunctionSetAssignmentsList', items, 30));
  }));

  router.get('/r/:deviceToken/programs', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const assignedIds = new Set(device.assignedProgramIds);
    const programs = (await domain.programs(connectionId)).filter((program) => assignedIds.has(program.id));
    sendXml(response, listDocument(request, 'DERProgramList', programs.map(programXml), 30));
  }));

  router.get('/r/:programToken/controls', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const program = await requireProgramToken(domain, connectionId, request.params.programToken);
    const controls = await domain.publishedControls(connectionId, program);
    const items = controls.map(control => serializeDERControl(controlValue(control, program), { listItem: true }));
    sendXml(response, listDocument(request, 'DERControlList', items, 30));
  }));

  router.get('/r/:programToken/controls/:controlToken', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const program = await requireProgramToken(domain, connectionId, request.params.programToken);
    const controls = await domain.publishedControls(connectionId, program);
    const control = controls.find(item => opaqueToken('control', connectionId, item.id) === request.params.controlToken);
    if (!control) throw httpError(404, 'DERControl not found');
    sendXml(response, serializeDERControl(controlValue(control, program)));
  }));

  router.get('/r/:programToken/default', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const program = await requireProgramToken(domain, connectionId, request.params.programToken);
    const control = program.defaultControl;
    if (!control) throw httpError(404, 'DefaultDERControl not found');
    sendXml(response, serializeDefaultDERControl({
      href: defaultHref(program), mRID: control.mRID, DERControlBase: controlBase(control, program),
    }));
  }));

  router.get('/r/:programToken/curves/:curveToken', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const program = await requireProgramToken(domain, connectionId, request.params.programToken);
    const token = request.params.curveToken;
    const curve = program.defaultControl?.curve?.token === token
      ? program.defaultControl.curve
      : (await domain.publishedControls(connectionId, program)).find(control => control.curve?.token === token)?.curve;
    if (!curve) throw httpError(404, 'DERCurve not found');
    sendXml(response, serializeDERCurve({ ...curve, href: curveHref(program, token) }));
  }));

  router.post('/r/:programToken/responses', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const token = request.params.programToken;
    const body = bodyText(request);
    const parsed = parseXml('DERControlResponse', () => parseDERControlResponse(body));
    const [device, program, control] = await Promise.all([
      domain.device(connectionId, parsed.endDeviceLFDI),
      programByToken(domain, connectionId, token),
      domain.persistence().get<ControlRecord>(connectionId, 'control', parsed.subject),
    ]);
    const liveControl = program && control && belongsToProgram(control, program) ? control : undefined;
    const retained = liveControl ? undefined : await domain.retainedResponseTarget(connectionId, token, parsed.subject);
    if (!retained && !program) throw httpError(404, 'DERProgram not found');
    if (!device || (!liveControl && !retained)) {
      throw httpError(422, 'response does not match this connection, device, and program');
    }
    const legacy = program ? isLegacyProgram(program) : retained?.legacy;
    const key = `${parsed.subject}\0${parsed.endDeviceLFDI}\0${parsed.status}`;
    const stored = await domain.recordExchange({
      connectionId,
      recordType: 'response',
      id: opaqueToken('response', connectionId, legacy ? key : `${token}\0${key}`),
      category: `status-${parsed.status}`,
      deviceLfdi: parsed.endDeviceLFDI,
      subject: parsed.subject,
      xml: body,
    });
    if (liveControl?.opModFixedW !== undefined && parsed.status >= 3 && parsed.status !== 11) {
      await domain.completeControl(connectionId, liveControl);
    }
    response.setHeader('Location', `/sep2/r/${token}/responses/${stored.id}`);
    response.status(201).end();
  }));

  router.get('/r/:connectionToken/usage-points', route(async (request, response) => {
    const connectionId = await requireConnectionToken(domain, resolveConnection, request);
    const [devices, mirrors] = await Promise.all([domain.devices(connectionId), domain.mirrors(connectionId)]);
    const points = devices.flatMap((device) => [usagePointXml(device, 'standard'), usagePointXml(device, 'extensions')]);
    points.push(...mirrors.map((mirror) => mirrorXml(mirror)));
    sendXml(response, listDocument(request, 'MirrorUsagePointList', points, 300));
  }));

  // IEEE 2030.5 MirrorUsagePoint registration: 201 with the new resource's Location, or 204 with the
  // existing Location when the same device registers the same mRID again.
  router.post('/r/:connectionToken/usage-points', route(async (request, response) => {
    const connectionId = await requireConnectionToken(domain, resolveConnection, request);
    const body = bodyText(request);
    const parsed = parseXml('MirrorUsagePoint', () => parseMirrorUsagePoint(body));
    const devices = await domain.devices(connectionId);
    if (devices.some((device) => [`mup-${device.token}`, `fortress:mup-${device.token}`].includes(parsed.mRID))) {
      throw httpError(409, 'MirrorUsagePoint mRID is reserved by a provisioned usage point');
    }
    const { mirror, created } = await domain.registerMirror(connectionId, parsed);
    if (created) {
      await domain.recordExchange({ connectionId, recordType: 'telemetry', category: 'mirror-registration', deviceLfdi: mirror.deviceLfdi, xml: body });
    }
    response.setHeader('Location', mirrorHref(mirror));
    response.status(created ? 201 : 204).end();
  }));

  router.get('/r/:mirrorToken/mirror', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    sendXml(response, document('MirrorUsagePoint', [mirrorXml(await requireMirrorToken(domain, connectionId, request.params.mirrorToken), false)]));
  }));

  router.post('/r/:mirrorToken/mirror', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const mirror = await requireMirrorToken(domain, connectionId, request.params.mirrorToken);
    const body = bodyText(request);
    const parsed = parseXml('MirrorMeterReading', () => parseMirrorMeterReading(body));
    await domain.updateMirrorReading(mirror, parsed);
    await domain.recordExchange({ connectionId, recordType: 'telemetry', category: 'mirror-reading', deviceLfdi: mirror.deviceLfdi, xml: body });
    response.status(204).end();
  }));

  router.post('/r/:deviceToken/usage/:lane', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const lane = requireLane(request.params.lane);
    const body = bodyText(request);
    const parsed = parseXml('MirrorUsagePoint', () => parseMirrorUsagePoint(body));
    if (parsed.deviceLFDI !== device.lFDI) throw httpError(422, 'telemetry device LFDI does not match its discovered route');
    const expectedMrid = `${lane === 'extensions' ? 'fortress:' : ''}mup-${device.token}`;
    if (parsed.mRID !== expectedMrid) throw httpError(422, 'telemetry mRID does not match its discovered route');
    const extensionFlags = parsed.MirrorMeterReadings.map((reading) => reading.ReadingType.mRID?.startsWith('fortress:') === true);
    if (extensionFlags.some((isExtension) => isExtension !== (lane === 'extensions'))) {
      throw httpError(422, 'standard and extension telemetry must use separate discovered resources');
    }
    const stored = await domain.recordExchange({
      connectionId,
      recordType: 'telemetry',
      category: `mup-${lane}`,
      deviceLfdi: device.lFDI,
      xml: body,
    });
    response.setHeader('Location', `/sep2/r/${device.token}/usage/${lane}/${stored.id}`);
    response.status(201).end();
  }));

  router.get('/r/:deviceToken/ders', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const item = `<DER href="/sep2/r/${device.token}/der"><DERStatusLink href="/sep2/r/${device.token}/status"/>`
      + `<DERCapabilityLink href="/sep2/r/${device.token}/capability"/></DER>`;
    sendXml(response, listDocument(request, 'DERList', [item], 300));
  }));

  router.put('/r/:deviceToken/status', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const body = bodyText(request);
    // Both the legacy and the IEEE 2030.5 encodings are accepted; the document is kept as sent.
    parseXml('DERStatus', () => {
      try {
        return parseDERStatus(body);
      } catch {
        return parseDERStatus(body, { encoding: 'standard' });
      }
    });
    await domain.recordExchange({ connectionId, recordType: 'telemetry', category: 'der-status', deviceLfdi: device.lFDI, xml: body });
    await domain.saveDerStatus(connectionId, device.lFDI, body);
    response.status(204).end();
  }));

  router.get('/r/:deviceToken/status', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const status = await domain.derStatus(connectionId, device.lFDI);
    if (!status) throw httpError(404, 'DERStatus has not been reported');
    response.type('application/sep+xml').status(200).send(status);
  }));

  router.put('/r/:deviceToken/capability', route(async (request, response) => {
    const connectionId = await requireConnection(domain, resolveConnection, request);
    const device = await requireDeviceToken(domain, connectionId, request.params.deviceToken);
    const body = bodyText(request);
    parseXml('DERCapability', () => parseDERCapability(body));
    await domain.recordExchange({ connectionId, recordType: 'telemetry', category: 'der-capability', deviceLfdi: device.lFDI, xml: body });
    response.status(204).end();
  }));

  return router;
}

function endDeviceXml(device: DeviceRecord, includeRoot = true): string {
  const inner = `<DERListLink href="/sep2/r/${device.token}/ders" all="1"/>`
    + `<lFDI>${escapeXml(device.lFDI)}</lFDI><sFDI>${sfdiFromLfdi(device.lFDI)}</sFDI>`
    + `<changedTime>${device.updatedAt}</changedTime>`
    + `<FunctionSetAssignmentsListLink href="/sep2/r/${device.token}/assignments" all="${device.assignedProgramIds.length ? 1 : 0}"/>`;
  return includeRoot ? `<EndDevice href="${deviceHref(device)}">${inner}</EndDevice>` : inner;
}

function defaultHref(program: ProgramRecord): string {
  return `/sep2/r/${program.token}/default`;
}

function curveHref(program: ProgramRecord, token: string): string {
  return `/sep2/r/${program.token}/curves/${token}`;
}

function programXml(program: ProgramRecord): string {
  return `<DERProgram href="/sep2/r/${program.token}/program"><mRID>${escapeXml(program.mRID)}</mRID>`
    + (program.defaultControl ? `<DefaultDERControlLink href="${defaultHref(program)}"/>` : '')
    + `<DERControlListLink href="/sep2/r/${program.token}/controls"/><primacy>${program.primacy}</primacy></DERProgram>`;
}

function controlBase(setting: StoredSetting, program: ProgramRecord): DERControlBase {
  if (setting.curve) {
    const href = curveHref(program, setting.curve.token);
    return setting.curve.curveType === 11 ? { opModVoltVar: href } : { opModVoltWatt: href };
  }
  return { opModFixedPFInjectW: setting.opModFixedPFInjectW };
}

function controlValue(control: ControlRecord, program: ProgramRecord): DERControl {
  return {
    href: `/sep2/r/${program.token}/controls/${opaqueToken('control', control.connectionId, control.id)}`,
    replyTo: `/sep2/r/${program.token}/responses`,
    responseRequired: control.responseRequired,
    mRID: control.mRID,
    creationTime: control.creationTime,
    EventStatus: { currentStatus: control.currentStatus, dateTime: control.updatedAt, potentiallySuperseded: false },
    interval: { start: control.start, duration: control.duration },
    DERControlBase: {
      ...controlBase(control, program),
      opModConnect: control.opModConnect,
      opModMaxLimW: control.opModMaxLimW,
      opModFixedW: control.opModFixedW,
    },
  };
}

function usagePointXml(device: DeviceRecord, lane: 'standard' | 'extensions'): string {
  const extension = lane === 'extensions';
  return `<MirrorUsagePoint href="/sep2/r/${device.token}/usage/${lane}">`
    + `<mRID>${extension ? 'fortress:' : ''}mup-${device.token}</mRID>`
    + `<postRate>${extension ? 600 : 300}</postRate><deviceLFDI>${device.lFDI}</deviceLFDI></MirrorUsagePoint>`;
}

function mirrorHref(mirror: MirrorRecord): string {
  return `/sep2/r/${mirror.token}/mirror`;
}

function readingTypeXml(type: ReadingType): string {
  const field = (name: string, value: number | undefined): string => value === undefined ? '' : `<${name}>${value}</${name}>`;
  return `<ReadingType>${field('dataQualifier', type.dataQualifier)}${field('flowDirection', type.flowDirection)}`
    + `${field('kind', type.kind)}${field('phase', type.phase)}${field('powerOfTenMultiplier', type.powerOfTenMultiplier)}`
    + `${field('uom', type.uom)}</ReadingType>`;
}

function mirrorXml(mirror: MirrorRecord, includeRoot = true): string {
  const description = (value: string | undefined): string => value === undefined ? '' : `<description>${escapeXml(value)}</description>`;
  const baseFields = (mirror.roleFlags !== undefined ? `<roleFlags>${escapeXml(mirror.roleFlags)}</roleFlags>` : '')
    + (mirror.serviceCategoryKind !== undefined ? `<serviceCategoryKind>${mirror.serviceCategoryKind}</serviceCategoryKind>` : '')
    + (mirror.status !== undefined ? `<status>${mirror.status}</status>` : '');
  const readings = mirror.readings.map((reading) => `<MirrorMeterReading><mRID>${escapeXml(reading.mRID)}</mRID>`
    + `${description(reading.description)}`
    + (reading.latest
      ? `<Reading><timePeriod><duration>${reading.latest.timePeriod.duration}</duration><start>${reading.latest.timePeriod.start}</start></timePeriod>`
        + `<value>${reading.latest.value}</value></Reading>`
      : '')
    + `${readingTypeXml(reading.ReadingType)}</MirrorMeterReading>`).join('');
  const inner = `<mRID>${escapeXml(mirror.mRID)}</mRID>${description(mirror.description)}${baseFields}`
    + `<deviceLFDI>${escapeXml(mirror.deviceLfdi)}</deviceLFDI>${readings}<postRate>${REGISTERED_MIRROR_POST_RATE}</postRate>`;
  return includeRoot ? `<MirrorUsagePoint href="${mirrorHref(mirror)}">${inner}</MirrorUsagePoint>` : inner;
}

function listDocument(request: Request, root: string, allItems: string[], pollRate: number): string {
  const { start, limit } = pagination(request);
  const items = allItems.slice(start, start + limit);
  const nextStart = start + limit;
  const next = nextStart < allItems.length
    ? `<Link rel="next" href="${escapeXml(`${request.baseUrl}${request.path}?s=${nextStart}&l=${limit}`)}"/>`
    : '';
  const counts = ` all="${allItems.length}" results="${items.length}"`;
  if (root === 'DERControlList') return document(root, [items.join(''), next], counts);
  if (root === 'DERProgramList' || root === 'EndDeviceList') {
    return document(root, [items.join(''), next], counts + ` pollRate="${pollRate}"`);
  }
  return document(root, [items.join(''), `<pollRate>${pollRate}</pollRate>`, next], counts);
}

function pagination(request: Request): { start: number; limit: number } {
  const start = positiveInteger(request.query.s, 0, 's');
  const limit = positiveInteger(request.query.l, DEFAULT_PAGE_SIZE, 'l');
  if (limit < 1 || limit > MAX_PAGE_SIZE) throw httpError(400, `l must be between 1 and ${MAX_PAGE_SIZE}`);
  return { start, limit };
}

function positiveInteger(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw httpError(400, `${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw httpError(400, `${name} must be a safe integer`);
  return parsed;
}

async function requireConnection(
  domain: PartnerDomain,
  resolver: ConnectionResolver,
  request: Request,
): Promise<string> {
  const connectionId = await resolver(request);
  if (!connectionId) throw httpError(401, 'authenticated partner connection is required');
  if (!await domain.connection(connectionId)) throw httpError(403, 'partner connection is not authorized');
  return connectionId;
}

async function requireConnectionToken(domain: PartnerDomain, resolver: ConnectionResolver, request: Request): Promise<string> {
  const connectionId = await requireConnection(domain, resolver, request);
  if (request.params.connectionToken !== opaqueToken('connection', connectionId, connectionId)) throw httpError(404, 'resource not found');
  return connectionId;
}

async function requireDeviceToken(domain: PartnerDomain, connectionId: string, token: string): Promise<DeviceRecord> {
  const device = await domain.deviceByToken(connectionId, token);
  if (!device) throw httpError(404, 'EndDevice not found');
  return device;
}

async function requireMirrorToken(domain: PartnerDomain, connectionId: string, token: string): Promise<MirrorRecord> {
  const mirror = await domain.mirrorByToken(connectionId, token);
  if (!mirror) throw httpError(404, 'MirrorUsagePoint not found');
  return mirror;
}

async function programByToken(domain: PartnerDomain, connectionId: string, token: string): Promise<ProgramRecord | undefined> {
  return (await domain.programs(connectionId)).find(candidate => candidate.token === token);
}

async function requireProgramToken(domain: PartnerDomain, connectionId: string, token: string): Promise<ProgramRecord> {
  const program = await programByToken(domain, connectionId, token);
  if (!program) throw httpError(404, 'DERProgram not found');
  return program;
}

function requireLane(value: string): 'standard' | 'extensions' {
  if (value !== 'standard' && value !== 'extensions') throw httpError(404, 'telemetry lane not found');
  return value;
}

function route(handler: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: (error?: unknown) => void): void => {
    handler(request, response).catch(next);
  };
}

function document(root: string, contents: string[], attributes = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="${NS}"${attributes}>${contents.join('')}</${root}>`;
}

function sendXml(response: Response, body: string): void {
  response.type('application/sep+xml').status(200).send(body);
}

function bodyText(request: Request): string {
  if (typeof request.body !== 'string' || request.body.length === 0) throw httpError(400, 'SEP XML request body is required');
  return request.body;
}

function deviceHref(device: DeviceRecord): string {
  return `/sep2/r/${device.token}/device`;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function parseXml<T>(resource: string, parser: () => T): T {
  try {
    return parser();
  } catch (error) {
    throw httpError(400, `invalid ${resource}: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface HttpError extends Error { status: number }

function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}
