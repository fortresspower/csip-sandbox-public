import { createHash, randomUUID } from 'node:crypto';
import type { MirrorMeterReading, MirrorUsagePoint } from '@fortress-csip/protocol';
import type {
  AssignmentRecord,
  ConnectionIdentityRecord,
  ConnectionRecord,
  ControlRecord,
  DerStatusRecord,
  DeviceRecord,
  ExchangeRecord,
  MirrorRecord,
  PartnerPersistence,
  ProgramRecord,
  RetentionPolicy,
} from './persistence/port.js';
import { DEFAULT_RETENTION as DEFAULT_RETENTION_VALUE } from './persistence/port.js';

export interface PublishControlInput {
  connectionId: string;
  programId: string;
  mRID: string;
  start: number;
  duration: number;
  responseRequired?: string;
  opModFixedW: number;
}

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
      token: opaqueToken('program', connectionId, programId),
      primacy,
      createdAt: now,
      updatedAt: now,
    };
    if (!await this.#persistence.put(record, { ifAbsent: true })) {
      return (await this.#persistence.get<ProgramRecord>(connectionId, 'program', programId))!;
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
      .map((assignment) => this.#persistence.delete(connectionId, 'assignment', assignment.id)));
    const mirrors = await this.mirrors(connectionId);
    await Promise.all(mirrors
      .filter((mirror) => mirror.deviceLfdi === lFDI)
      .map((mirror) => this.#persistence.delete(connectionId, 'mirror', mirror.id)));
    await this.#persistence.delete(connectionId, 'der-status', lFDI);
    await this.#persistence.delete(connectionId, 'device', lFDI);
  }

  async moveAssignment(connectionId: string, programId: string, targetLfdi: string): Promise<void> {
    await this.#requireProgram(connectionId, programId);
    if (!await this.#persistence.get<DeviceRecord>(connectionId, 'device', targetLfdi)) {
      throw new Error('assignment target is not a registered EndDevice');
    }
    const now = this.#now();
    await this.#persistence.put({
      connectionId,
      recordType: 'assignment',
      id: programId,
      programId,
      targetLfdi,
      createdAt: now,
      updatedAt: now,
    });
  }

  async publishControl(input: PublishControlInput): Promise<ControlRecord> {
    await this.#requireProgram(input.connectionId, input.programId);
    validateId(input.mRID, 'control mRID');
    if (!Number.isSafeInteger(input.start) || input.start < 0) throw new Error('control start must be a non-negative safe integer');
    if (!Number.isSafeInteger(input.duration) || input.duration < 1 || input.duration > 900) {
      throw new Error('control duration must be between 1 and 900 seconds');
    }
    const extendedInput = input as PublishControlInput & { opModConnect?: unknown; opModMaxLimW?: unknown };
    if (extendedInput.opModConnect !== undefined || extendedInput.opModMaxLimW !== undefined) {
      throw new Error('initial interoperability profile supports only opModFixedW');
    }
    if (!Number.isFinite(input.opModFixedW) || Math.abs(input.opModFixedW) > 5_000) {
      throw new Error('opModFixedW must be within -5000..5000 W');
    }
    const responseRequired = input.responseRequired ?? '03';
    if (!/^[0-9a-fA-F]{2}$/.test(responseRequired) || (Number.parseInt(responseRequired, 16) & ~0x07) !== 0) {
      throw new Error('responseRequired must be a one-byte hexadecimal value using only supported bits 0..2');
    }
    const existing = await this.#persistence.get<ControlRecord>(input.connectionId, 'control', input.mRID);
    if (existing) throw new Error('control mRID is immutable and already exists');
    const now = this.#now();
    const record: ControlRecord = {
      connectionId: input.connectionId,
      recordType: 'control',
      id: input.mRID,
      programId: input.programId,
      mRID: input.mRID,
      creationTime: now,
      start: input.start,
      duration: input.duration,
      currentStatus: 1,
      responseRequired: responseRequired.toLowerCase(),
      opModFixedW: input.opModFixedW,
      createdAt: now,
      updatedAt: now,
    };
    if (!await this.#persistence.put(record, { ifAbsent: true })) throw new Error('control mRID is immutable and already exists');
    return record;
  }

  async controls(connectionId: string, programId?: string): Promise<ControlRecord[]> {
    const controls = await this.#persistence.list<ControlRecord>(connectionId, 'control');
    return programId ? controls.filter((control) => control.programId === programId) : controls;
  }

  async completeControl(connectionId: string, mRID: string, status: number): Promise<ControlRecord> {
    const control = await this.#persistence.get<ControlRecord>(connectionId, 'control', mRID);
    if (!control) throw new Error('control not found');
    const now = this.#now();
    const completed = {
      ...control,
      currentStatus: status,
      completedAt: now,
      updatedAt: now,
      expiresAt: now + this.#retention.historySeconds,
    };
    await this.#persistence.put(completed);
    return completed;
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

  /** Stores the latest Reading of one registered MirrorMeterReading; its identity and ReadingType must match. */
  async updateMirrorReading(mirror: MirrorRecord, meterReading: MirrorMeterReading): Promise<MirrorRecord> {
    const index = mirror.readings.findIndex(({ mRID }) => mRID === meterReading.mRID);
    if (index < 0) throw Object.assign(new Error('MirrorMeterReading mRID is not registered on this MirrorUsagePoint'), { status: 422 });
    const registered = mirror.readings[index].ReadingType;
    const posted = meterReading.ReadingType;
    if (posted.uom !== registered.uom
      || (posted.powerOfTenMultiplier ?? 0) !== (registered.powerOfTenMultiplier ?? 0)
      || (posted.phase ?? 0) !== (registered.phase ?? 0)) {
      throw Object.assign(new Error('MirrorMeterReading ReadingType does not match its registration'), { status: 422 });
    }
    const readings = mirror.readings.map((reading, position) => position === index ? { ...reading, latest: meterReading.Reading } : reading);
    const updated: MirrorRecord = { ...mirror, readings, updatedAt: this.#now() };
    await this.#persistence.put(updated);
    return updated;
  }

  async saveDerStatus(connectionId: string, lFDI: string, xml: string): Promise<void> {
    const now = this.#now();
    const record: DerStatusRecord = { connectionId, recordType: 'der-status', id: lFDI, xml, createdAt: now, updatedAt: now };
    await this.#persistence.put(record);
  }

  async derStatus(connectionId: string, lFDI: string): Promise<string | undefined> {
    return (await this.#persistence.get<DerStatusRecord>(connectionId, 'der-status', lFDI))?.xml;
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
