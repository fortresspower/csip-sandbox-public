import { isDeepStrictEqual } from 'node:util';
import type {
  ConnectionIdentityRecord,
  ConnectionRecord,
  ControlRecord,
  ProgramRecord,
  PartnerPersistence,
  PartnerRecord,
  PutOptions,
  RecordType,
} from './port.js';

export interface MemoryPersistenceState {
  records: Map<string, PartnerRecord>;
  identityClaims: Map<string, string>;
}

export function createMemoryPersistenceState(): MemoryPersistenceState {
  return { records: new Map(), identityClaims: new Map() };
}

export class MemoryPartnerPersistence implements PartnerPersistence {
  readonly #state: MemoryPersistenceState;
  readonly #now: () => number;

  constructor(options: { state?: MemoryPersistenceState; now?: () => number } = {}) {
    this.#state = options.state ?? createMemoryPersistenceState();
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
  }

  async get<T extends PartnerRecord>(connectionId: string, recordType: T['recordType'], id: string): Promise<T | undefined> {
    const record = this.#state.records.get(key(connectionId, recordType, id));
    if (!record || this.#expired(record)) return undefined;
    return structuredClone(record) as T;
  }

  async list<T extends PartnerRecord>(connectionId: string, recordType: T['recordType']): Promise<T[]> {
    return [...this.#state.records.values()]
      .filter((record) => record.connectionId === connectionId && record.recordType === recordType && !this.#expired(record))
      .map((record) => structuredClone(record) as T)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async put(record: PartnerRecord, options: PutOptions = {}): Promise<boolean> {
    const recordKey = key(record.connectionId, record.recordType, record.id);
    const existing = this.#state.records.get(recordKey);
    if (options.ifAbsent && existing && !this.#expired(existing)) return false;
    if (options.ifMatches && !isDeepStrictEqual(existing, options.ifMatches)) return false;
    if (options.ifProgram) {
      const program = this.#state.records.get(key(record.connectionId, 'program', options.ifProgram.id));
      if (program?.recordType !== 'program' || program.token !== options.ifProgram.token) return false;
      if (record.recordType === 'control') program.controlRevision = (program.controlRevision ?? 0) + 1;
    }
    this.#state.records.set(recordKey, structuredClone(record));
    return true;
  }

  async delete(connectionId: string, recordType: RecordType, id: string, ifTargetLfdi?: string): Promise<boolean> {
    const recordKey = key(connectionId, recordType, id);
    const existing = this.#state.records.get(recordKey);
    if (ifTargetLfdi !== undefined && (existing?.recordType !== 'assignment' || existing.targetLfdi !== ifTargetLfdi)) return false;
    this.#state.records.delete(recordKey);
    return true;
  }

  async deleteUnassignedProgram(program: ProgramRecord): Promise<boolean> {
    const recordKey = key(program.connectionId, 'program', program.id);
    if (this.#state.records.has(key(program.connectionId, 'assignment', program.id))
      || !isDeepStrictEqual(this.#state.records.get(recordKey), program)) return false;
    return this.#state.records.delete(recordKey);
  }

  async deleteProgramControl(control: ControlRecord): Promise<void> {
    const recordKey = key(control.connectionId, 'control', control.id);
    const current = this.#state.records.get(recordKey);
    if (current?.recordType === 'control' && current.programId === control.programId
      && current.programToken === control.programToken) this.#state.records.delete(recordKey);
  }

  async createConnectionWithIdentity(
    connection: ConnectionRecord,
    identity: ConnectionIdentityRecord,
  ): Promise<boolean> {
    const connectionKey = key(connection.connectionId, 'connection', connection.connectionId);
    if (this.#state.records.has(connectionKey) || this.#state.identityClaims.has(identity.aggregatorLfdi)) return false;
    this.#state.records.set(connectionKey, structuredClone(connection));
    this.#state.records.set(key(identity.connectionId, 'connection-identity', identity.id), structuredClone(identity));
    this.#state.identityClaims.set(identity.aggregatorLfdi, identity.connectionId);
    return true;
  }

  async authorizeConnectionIdentity(identity: ConnectionIdentityRecord): Promise<boolean> {
    const owner = this.#state.identityClaims.get(identity.aggregatorLfdi);
    if (owner !== undefined && owner !== identity.connectionId) return false;
    this.#state.identityClaims.set(identity.aggregatorLfdi, identity.connectionId);
    this.#state.records.set(key(identity.connectionId, 'connection-identity', identity.id), structuredClone(identity));
    return true;
  }

  async revokeConnectionIdentity(connectionId: string, aggregatorLfdi: string): Promise<void> {
    const owner = this.#state.identityClaims.get(aggregatorLfdi);
    if (owner !== undefined && owner !== connectionId) throw new Error('aggregator LFDI belongs to another connection');
    this.#state.records.delete(key(connectionId, 'connection-identity', aggregatorLfdi));
    this.#state.identityClaims.delete(aggregatorLfdi);
  }

  async findConnectionByAggregatorLfdi(aggregatorLfdi: string): Promise<ConnectionRecord | undefined> {
    const connectionId = this.#state.identityClaims.get(aggregatorLfdi);
    return connectionId ? this.get(connectionId, 'connection', connectionId) : undefined;
  }

  #expired(record: PartnerRecord): boolean {
    if (record.expiresAt === undefined || record.expiresAt > this.#now()) return false;
    this.#state.records.delete(key(record.connectionId, record.recordType, record.id));
    return true;
  }
}

function key(connectionId: string, recordType: RecordType, id: string): string {
  return `${connectionId}\0${recordType}\0${id}`;
}
