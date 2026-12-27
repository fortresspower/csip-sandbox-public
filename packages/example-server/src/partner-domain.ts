import { createHash, randomUUID } from 'node:crypto';
import type { MirrorMeterReading, MirrorUsagePoint } from '@fortress-csip/protocol';
import { derReports } from './der-reports.js';
import { checkedSetting, checkGridMrid, type EventSetting, type GridSetting } from './grid-settings.js';
import type {
  AssignmentRecord,
  ConnectionIdentityRecord,
  ConnectionRecord,
  ControlRecord,
  DerReportRecord,
  DeviceRecord,
  ExchangeRecord,
  MirrorRecord,
  PartnerPersistence,
  ProgramRecord,
  ResponseTargetRecord,
  RetentionPolicy,
} from './persistence/port.js';
import { DEFAULT_RETENTION as DEFAULT_RETENTION_VALUE } from './persistence/port.js';

interface ControlIdentity {
  connectionId: string;
  programId: string;
  mRID: string;
}

export type PublishDefaultInput = ControlIdentity & GridSetting;
export type PublishControlInput = ControlIdentity & EventSetting & {
  start: number;
  duration: number;
  responseRequired?: string;
};

export type RecordExchangeInput = Omit<ExchangeRecord, 'id' | 'createdAt' | 'updatedAt' | 'expiresAt'> & {
  id?: string;
};

export class PartnerDomain {
  readonly #persistence: PartnerPersistence;
  readonly #now: () => number;
  readonly #retention: RetentionPolicy;

  constructor(options: { persistence: PartnerPersistence; now?: () => number; retention?: RetentionPolicy }) {
    this.#persistence = options.persistence;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    this.#retention = options.retention ?? DEFAULT_RETENTION_VALUE;
    if (!Number.isSafeInteger(this.#retention.historySeconds) || this.#retention.historySeconds <= 0) {
      throw new Error('history retention must be a positive safe integer');
    }
  }

  persistence(): PartnerPersistence {
    return this.#persistence;
  }

  async createConnection(connectionId: string, aggregatorLfdi: string): Promise<ConnectionRecord> {
    validateId(connectionId, 'connectionId');
    if (!isCanonicalLfdi(aggregatorLfdi)) throw new Error('aggregator LFDI must be 40 lowercase hexadecimal characters');
    const existing = await this.#persistence.get<ConnectionRecord>(connectionId, 'connection', connectionId);
    if (existing) {
      await this.#authorizeConnectionIdentity(existing, aggregatorLfdi);
      return existing;
    }
    const now = this.#now();
    const record: ConnectionRecord = {
      connectionId,
      recordType: 'connection',
      id: connectionId,
      aggregatorLfdi,
      createdAt: now,
      updatedAt: now,
    };
    if (await this.#persistence.createConnectionWithIdentity(record, identityRecord(record, aggregatorLfdi, now))) {
      return record;
    }
    const concurrent = await this.#persistence.get<ConnectionRecord>(connectionId, 'connection', connectionId);
    if (!concurrent) throw new Error('aggregator LFDI is already authorized for another connection');
    await this.#authorizeConnectionIdentity(concurrent, aggregatorLfdi);
    return concurrent;
  }

  connection(connectionId: string): Promise<ConnectionRecord | undefined> {
    return this.#persistence.get(connectionId, 'connection', connectionId);
  }

  async rotateConnectionIdentity(connectionId: string, aggregatorLfdi: string): Promise<ConnectionRecord> {
    if (!isCanonicalLfdi(aggregatorLfdi)) throw new Error('aggregator LFDI must be 40 lowercase hexadecimal characters');
    const existing = await this.#requireConnection(connectionId);
    await this.#authorizeConnectionIdentity(existing, aggregatorLfdi);
    if (existing.aggregatorLfdi === aggregatorLfdi) return existing;
    const rotated = { ...existing, aggregatorLfdi, updatedAt: this.#now() };
    await this.#persistence.put(rotated);
    return rotated;
  }

  async revokeConnectionIdentity(connectionId: string, aggregatorLfdi: string): Promise<void> {
    if (!isCanonicalLfdi(aggregatorLfdi)) throw new Error('aggregator LFDI must be 40 lowercase hexadecimal characters');
    const connection = await this.#requireConnection(connectionId);
    if (connection.aggregatorLfdi === aggregatorLfdi) {
      throw new Error('cannot revoke the active aggregator LFDI; rotate the connection first');
    }
    const identities = await this.#persistence.list<ConnectionIdentityRecord>(connectionId, 'connection-identity');
    if (!identities.some((identity) => identity.aggregatorLfdi === aggregatorLfdi)) return;
    if (identities.length <= 1) throw new Error('cannot revoke the last authorized aggregator LFDI');
    await this.#persistence.revokeConnectionIdentity(connectionId, aggregatorLfdi);
  }

  async createProgram(connectionId: string, programId: string, mRID: string, primacy = 0): Promise<ProgramRecord> {
    await this.#requireConnection(connectionId);
    validateId(programId, 'programId');
    validateId(mRID, 'program mRID');
    if (!Number.isSafeInteger(primacy) || primacy < 0 || primacy > 255) {
      throw new Error('program primacy must be a safe integer between 0 and 255');
    }
    const existing = await this.#persistence.get<ProgramRecord>(connectionId, 'program', programId);
    if (existing) return existing;
    const now = this.#now();
    const record: ProgramRecord = {
      connectionId,
      recordType: 'program',
      id: programId,
      mRID,
      token: opaqueToken('program', connectionId, randomUUID()),
      primacy,
      createdAt: now,
      updatedAt: now,
    };
    if (!await this.#persistence.put(record, { ifAbsent: true })) {
      return this.#requireProgram(connectionId, programId);
    }
    return record;
  }

  programs(connectionId: string): Promise<ProgramRecord[]> {
    return this.#persistence.list(connectionId, 'program');
  }

  async registerDevice(connectionId: string, lFDI: string): Promise<{ device: DeviceRecord; created: boolean }> {
    await this.#requireConnection(connectionId);
    if (!isCanonicalLfdi(lFDI)) throw new Error('EndDevice LFDI must be 40 lowercase hexadecimal characters');
    const now = this.#now();
    const record: DeviceRecord = {
      connectionId,
      recordType: 'device',
      id: lFDI,
      lFDI,
      token: opaqueToken('device', connectionId, lFDI),
      assignedProgramIds: [],
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.#persistence.put(record, { ifAbsent: true });
    return { device: created ? record : (await this.#persistence.get<DeviceRecord>(connectionId, 'device', lFDI))!, created };
  }

  async devices(connectionId: string): Promise<DeviceRecord[]> {
    const [devices, assignments] = await Promise.all([
      this.#persistence.list<DeviceRecord>(connectionId, 'device'),
      this.#persistence.list<AssignmentRecord>(connectionId, 'assignment'),
    ]);
    return devices.map((device) => ({
      ...device,
      assignedProgramIds: assignments
        .filter((assignment) => assignment.targetLfdi === device.lFDI)
        .map((assignment) => assignment.programId)
        .sort(),
    }));
  }

  async device(connectionId: string, lFDI: string): Promise<DeviceRecord | undefined> {
    return (await this.devices(connectionId)).find((device) => device.lFDI === lFDI);
  }

  async deviceByToken(connectionId: string, token: string): Promise<DeviceRecord | undefined> {
    return (await this.devices(connectionId)).find((device) => device.token === token);
  }

  async deleteDevice(connectionId: string, lFDI: string): Promise<void> {
    const assignments = await this.#persistence.list<AssignmentRecord>(connectionId, 'assignment');
    await Promise.all(assignments
      .filter((assignment) => assignment.targetLfdi === lFDI)
      .map((assignment) => this.#persistence.delete(connectionId, 'assignment', assignment.id, lFDI)));
    const mirrors = await this.mirrors(connectionId);
    await Promise.all(mirrors
      .filter((mirror) => mirror.deviceLfdi === lFDI)
      .map((mirror) => this.#persistence.delete(connectionId, 'mirror', mirror.id)));
    await Promise.all(derReports.map(({ path }) => this.#persistence.delete(connectionId, `der-${path}`, lFDI)));
    await this.#persistence.delete(connectionId, 'device', lFDI);
  }

  async moveAssignment(connectionId: string, programId: string, targetLfdi: string): Promise<void> {
    const program = await this.#requireProgram(connectionId, programId);
    if (!await this.#persistence.get<DeviceRecord>(connectionId, 'device', targetLfdi)) {
      throw new Error('assignment target is not a registered EndDevice');
    }
    const now = this.#now();
    if (!await this.#persistence.put({
      connectionId,
      recordType: 'assignment',
      id: programId,
      programId,
      targetLfdi,
      createdAt: now,
      updatedAt: now,
    }, { ifProgram: program })) throw new Error('program changed during assignment');
  }

  async removeAssignment(connectionId: string, programId: string, targetLfdi: string): Promise<void> {
    if (!await this.#persistence.delete(connectionId, 'assignment', programId, targetLfdi)) {
      throw new Error('program is not assigned to this device');
    }
  }

  async recoverProgramControls(connectionId: string, programId: string): Promise<void> {
    const controls = await this.controls(connectionId);
    const current = await this.#persistence.get<ProgramRecord>(connectionId, 'program', programId);
    for (const control of controls) {
      if (control.programId !== programId || (current && belongsToProgram(control, current))) continue;
      await this.#persistence.deleteProgramControl(control);
    }
  }

  async removeProgram(connectionId: string, programId: string): Promise<boolean> {
    const program = await this.#requireProgram(connectionId, programId);
    if (await this.#persistence.get(connectionId, 'assignment', programId)) {
      throw new Error('remove the assignment before removing the program');
    }
    const controls = await this.controls(connectionId, program);
    const now = this.#now();
    for (const control of controls) {
      if (control.responseRequired === '00') continue;
      if (!await this.#persistence.put({
        connectionId,
        recordType: 'response-target',
        id: responseTargetId(program.token, control.mRID),
        ...(isLegacyProgram(program) ? { legacy: true } : {}),
        createdAt: now,
        updatedAt: now,
        expiresAt: now + this.#retention.historySeconds,
      })) throw new Error('could not retain response destination');
    }
    if (!await this.#persistence.deleteUnassignedProgram(program)) {
      throw new Error('program changed or has an assignment to remove first');
    }
    for (const control of controls) await this.#persistence.deleteProgramControl(control);
    return true;
  }

  retainedResponseTarget(connectionId: string, token: string, subject: string): Promise<ResponseTargetRecord | undefined> {
    return this.#persistence.get<ResponseTargetRecord>(connectionId, 'response-target', responseTargetId(token, subject));
  }

  async publishDefault(input: PublishDefaultInput): Promise<void> {
    const { connectionId, programId, mRID, ...setting } = input;
    checkGridMrid(mRID, 'default mRID');
    const now = this.#now();
    const defaultControl = { mRID, ...checkedSetting(setting, now, false) };
    const program = await this.#requireProgram(connectionId, programId);
    if (!await this.#persistence.put({ ...program, defaultControl, updatedAt: now }, { ifMatches: program })) {
      throw new Error('program changed during default publication');
    }
  }

  async withdrawDefault(connectionId: string, programId: string): Promise<void> {
    const program = await this.#requireProgram(connectionId, programId);
    const { defaultControl, ...rest } = program;
    if (defaultControl && !await this.#persistence.put({ ...rest, updatedAt: this.#now() }, { ifMatches: program })) {
      throw new Error('program changed during default withdrawal');
    }
  }

  async publishControl(input: PublishControlInput): Promise<ControlRecord> {
    const { connectionId, programId, mRID, start, duration, responseRequired: requested, ...setting } = input;
    const now = this.#now();
    const mode = checkedSetting(setting, now, true);
    const fixedW = 'opModFixedW' in setting;
    if (fixedW) validateId(mRID, 'control mRID');
    else checkGridMrid(mRID, 'control mRID');
    const responseRequired = requested ?? (fixedW ? '03' : '07');
    if (!Number.isSafeInteger(start) || start < 0) throw new Error('control start must be a non-negative safe integer');
    if (!Number.isSafeInteger(duration) || duration < 1 || duration > 900) {
      throw new Error('control duration must be between 1 and 900 seconds');
    }
    if (typeof responseRequired !== 'string' || !/^0[0-7]$/.test(responseRequired)) {
      throw new Error('responseRequired must be a one-byte hexadecimal value using only supported bits 0..2');
    }
    const program = await this.#requireProgram(connectionId, programId);
    const record: ControlRecord = {
      connectionId,
      recordType: 'control',
      id: mRID,
      programId,
      programToken: program.token,
      mRID,
      creationTime: now,
      start,
      duration,
      currentStatus: !fixedW && start > now ? 0 : 1,
      responseRequired,
      ...mode,
      ...(fixedW ? {} : { expiresAt: start + duration + this.#retention.historySeconds }),
      createdAt: now,
      updatedAt: now,
    };
    if (!await this.#persistence.put(record, { ifAbsent: true, ifProgram: program })) {
      throw new Error('program changed or immutable control mRID already exists');
    }
    return record;
  }

  async controls(connectionId: string, owner?: string | ProgramRecord): Promise<ControlRecord[]> {
    const program = typeof owner === 'string'
      ? await this.#persistence.get<ProgramRecord>(connectionId, 'program', owner)
      : owner;
    if (owner && !program) return [];
    const controls = await this.#persistence.list<ControlRecord>(connectionId, 'control');
    return program ? controls.filter(control => belongsToProgram(control, program)) : controls;
  }

  /** Grid events expire on the wire. Fixed-power events retain their original history-based visibility. */
  async publishedControls(connectionId: string, program: string | ProgramRecord): Promise<ControlRecord[]> {
    const now = this.#now();
    return (await this.controls(connectionId, program))
      .filter(control => control.opModFixedW !== undefined || now < control.start + control.duration)
      .map(control => control.currentStatus === 0 && now >= control.start
        ? { ...control, currentStatus: 1, updatedAt: control.start } : control);
  }

  async #ownedControl(connectionId: string, mRID: string): Promise<ControlRecord> {
    const control = await this.#persistence.get<ControlRecord>(connectionId, 'control', mRID);
    if (!control) throw new Error('control not found');
    const program = await this.#requireProgram(connectionId, control.programId);
    if (!belongsToProgram(control, program)) throw new Error('control not found in program');
    return control;
  }

  async cancelControl(connectionId: string, programId: string, mRID: string): Promise<ControlRecord> {
    const control = await this.#ownedControl(connectionId, mRID);
    if (control.programId !== programId) throw new Error('control not found in program');
    if (control.currentStatus === 2) return control;
    if (control.completedAt !== undefined || this.#now() >= control.start + control.duration) {
      throw new Error('cannot cancel a completed control');
    }
    return this.#complete(control, 2);
  }

  async completeControl(connectionId: string, subject: string | ControlRecord, status?: number): Promise<ControlRecord> {
    const control = typeof subject === 'string' ? await this.#ownedControl(connectionId, subject) : subject;
    if (control.connectionId !== connectionId) throw new Error('control not found');
    if (control.completedAt !== undefined) return control;
    return this.#complete(control, status ?? control.currentStatus);
  }

  async #complete(control: ControlRecord, status: number): Promise<ControlRecord> {
    const now = this.#now();
    const completed = {
      ...control,
      currentStatus: status,
      completedAt: now,
      updatedAt: now,
      expiresAt: control.opModFixedW === undefined
        ? control.start + control.duration + this.#retention.historySeconds
        : status === 2
          ? Math.max(now + this.#retention.historySeconds, control.start + control.duration)
          : now + this.#retention.historySeconds,
    };
    if (await this.#persistence.put(completed, { ifMatches: control })) return completed;
    const current = await this.#persistence.get<ControlRecord>(control.connectionId, 'control', control.id);
    if (!current || current.programToken !== control.programToken || current.completedAt === undefined) throw new Error('control changed during completion');
    if (status === 2 && current.currentStatus !== 2) throw new Error('cannot cancel a completed control');
    return current;
  }

  async recordExchange(input: RecordExchangeInput): Promise<ExchangeRecord> {
    await this.#requireConnection(input.connectionId);
    const now = this.#now();
    const id = input.id ?? randomUUID();
    const record: ExchangeRecord = {
      ...input,
      id,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.#retention.historySeconds,
    };
    if (!await this.#persistence.put(record, { ifAbsent: input.id !== undefined })) {
      return (await this.#persistence.get<ExchangeRecord>(input.connectionId, input.recordType, id))!;
    }
    return record;
  }

  /**
   * Registers a client MirrorUsagePoint. An identical mRID for the same device returns the existing
   * record with `created: false`; the same mRID for another device is a conflict.
   */
  async registerMirror(connectionId: string, usagePoint: MirrorUsagePoint): Promise<{ mirror: MirrorRecord; created: boolean }> {
    await this.#requireConnection(connectionId);
    if (!await this.#persistence.get<DeviceRecord>(connectionId, 'device', usagePoint.deviceLFDI)) {
      throw Object.assign(new Error('MirrorUsagePoint deviceLFDI is not a registered EndDevice'), { status: 422 });
    }
    if (!/^[0-9A-Fa-f]{1,32}$/.test(usagePoint.mRID)) {
      throw Object.assign(new Error('MirrorUsagePoint mRID must be HexBinary128'), { status: 422 });
    }
    const readings = [...usagePoint.MirrorMeterReadings, ...(usagePoint.MirrorMeterReadingDefinitions ?? [])]
      .map(({ mRID, description, ReadingType }) => ({ mRID, ...(description !== undefined ? { description } : {}), ReadingType }));
    if (readings.length === 0 || new Set(readings.map(({ mRID }) => mRID)).size !== readings.length) {
      throw Object.assign(new Error('MirrorUsagePoint must define each MirrorMeterReading mRID once'), { status: 422 });
    }
    const existing = await this.#persistence.get<MirrorRecord>(connectionId, 'mirror', usagePoint.mRID);
    if (existing) return { mirror: this.#sameMirror(existing, usagePoint.deviceLFDI), created: false };
    const now = this.#now();
    const record: MirrorRecord = {
      connectionId,
      recordType: 'mirror',
      id: usagePoint.mRID,
      mRID: usagePoint.mRID,
      token: opaqueToken('mirror', connectionId, usagePoint.mRID),
      deviceLfdi: usagePoint.deviceLFDI,
      ...(usagePoint.description !== undefined ? { description: usagePoint.description } : {}),
      ...(usagePoint.roleFlags !== undefined ? { roleFlags: usagePoint.roleFlags } : {}),
      ...(usagePoint.serviceCategoryKind !== undefined ? { serviceCategoryKind: usagePoint.serviceCategoryKind } : {}),
      ...(usagePoint.status !== undefined ? { status: usagePoint.status } : {}),
      readings,
      createdAt: now,
      updatedAt: now,
    };
    if (await this.#persistence.put(record, { ifAbsent: true })) return { mirror: record, created: true };
    const concurrent = (await this.#persistence.get<MirrorRecord>(connectionId, 'mirror', usagePoint.mRID))!;
    return { mirror: this.#sameMirror(concurrent, usagePoint.deviceLFDI), created: false };
  }

  mirrors(connectionId: string): Promise<MirrorRecord[]> {
    return this.#persistence.list(connectionId, 'mirror');
  }

  async mirrorByToken(connectionId: string, token: string): Promise<MirrorRecord | undefined> {
    return (await this.mirrors(connectionId)).find((mirror) => mirror.token === token);
  }

  updateMirrorReading(mirror: MirrorRecord, meterReading: MirrorMeterReading): Promise<MirrorRecord> {
    return this.updateMirrorReadings(mirror, [meterReading]);
  }

  /** Validate the entire batch against the registration before making one durable write. */
  async updateMirrorReadings(mirror: MirrorRecord, batch: MirrorMeterReading[]): Promise<MirrorRecord> {
    const readings = [...mirror.readings];
    const indices = new Map(readings.map((reading, i) => [reading.mRID, i]));
    for (const meterReading of batch) {
      const index = indices.get(meterReading.mRID);
      if (index === undefined) {
        throw Object.assign(new Error('MirrorMeterReading mRID is not registered on this MirrorUsagePoint'), { status: 422 });
      }
      const registered = readings[index].ReadingType;
      const posted = meterReading.ReadingType;
      if (posted.uom !== registered.uom
        || (posted.powerOfTenMultiplier ?? 0) !== (registered.powerOfTenMultiplier ?? 0)
        || (posted.phase ?? 0) !== (registered.phase ?? 0)) {
        throw Object.assign(new Error('MirrorMeterReading ReadingType does not match its registration'), { status: 422 });
      }
      readings[index] = { ...readings[index], latest: meterReading.Reading };
    }
    const updated: MirrorRecord = { ...mirror, readings, updatedAt: this.#now() };
    await this.#persistence.put(updated);
    return updated;
  }

  async saveDerReport(connectionId: string, lFDI: string, recordType: DerReportRecord['recordType'], xml: string): Promise<void> {
    const now = this.#now();
    await this.#persistence.put({ connectionId, recordType, id: lFDI, xml, createdAt: now, updatedAt: now });
  }

  async derReport(connectionId: string, lFDI: string, recordType: DerReportRecord['recordType']): Promise<string | undefined> {
    return (await this.#persistence.get<DerReportRecord>(connectionId, recordType, lFDI))?.xml;
  }

  saveDerStatus(connectionId: string, lFDI: string, xml: string) {
    return this.saveDerReport(connectionId, lFDI, 'der-status', xml);
  }

  derStatus(connectionId: string, lFDI: string) {
    return this.derReport(connectionId, lFDI, 'der-status');
  }

  #sameMirror(existing: MirrorRecord, deviceLfdi: string): MirrorRecord {
    if (existing.deviceLfdi !== deviceLfdi) {
      throw Object.assign(new Error('MirrorUsagePoint mRID is already registered for another device'), { status: 409 });
    }
    return existing;
  }

  responses(connectionId: string): Promise<ExchangeRecord[]> {
    return this.#persistence.list(connectionId, 'response');
  }

  telemetry(connectionId: string): Promise<ExchangeRecord[]> {
    return this.#persistence.list(connectionId, 'telemetry');
  }

  async #requireConnection(connectionId: string): Promise<ConnectionRecord> {
    const connection = await this.connection(connectionId);
    if (!connection) throw new Error(`connection ${connectionId} does not exist`);
    return connection;
  }

  async #authorizeConnectionIdentity(connection: ConnectionRecord, aggregatorLfdi: string): Promise<void> {
    const now = this.#now();
    if (!await this.#persistence.authorizeConnectionIdentity(identityRecord(connection, aggregatorLfdi, now))) {
      throw new Error('aggregator LFDI is already authorized for another connection');
    }
  }

  async #requireProgram(connectionId: string, programId: string): Promise<ProgramRecord> {
    const program = await this.#persistence.get<ProgramRecord>(connectionId, 'program', programId);
    if (!program) throw new Error(`program ${programId} does not exist on connection ${connectionId}`);
    return program;
  }
}

function identityRecord(connection: ConnectionRecord, aggregatorLfdi: string, now: number): ConnectionIdentityRecord {
  return {
    connectionId: connection.connectionId,
    recordType: 'connection-identity',
    id: aggregatorLfdi,
    aggregatorLfdi,
    createdAt: now,
    updatedAt: now,
  };
}

function responseTargetId(token: string, subject: string): string {
  return createHash('sha256').update(JSON.stringify([token, subject])).digest('hex');
}

export function isLegacyProgram(program: ProgramRecord): boolean {
  return program.token === opaqueToken('program', program.connectionId, program.id);
}

export function belongsToProgram(control: ControlRecord, program: ProgramRecord): boolean {
  return control.connectionId === program.connectionId && control.programId === program.id
    && (control.programToken === undefined ? isLegacyProgram(program) : control.programToken === program.token);
}

export function opaqueToken(kind: string, connectionId: string, id: string): string {
  return `${kind.slice(0, 1)}-${createHash('sha256').update(`${kind}\0${connectionId}\0${id}`).digest('hex').slice(0, 20)}`;
}

function validateId(value: string, name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new Error(`${name} must start with a letter and contain only letters, numbers, dot, underscore, colon, or hyphen`);
  }
}

function isCanonicalLfdi(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}
