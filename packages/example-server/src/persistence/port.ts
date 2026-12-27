import type { DERControlBase, DERCurve, MirrorMeterReadingDefinition, Reading } from '@fortress-csip/protocol';

export type RecordType =
  | 'connection'
  | 'connection-identity'
  | 'device'
  | 'assignment'
  | 'program'
  | 'control'
  | 'response-target'
  | 'response'
  | 'telemetry'
  | 'evidence'
  | 'mirror'
  | DerReportRecord['recordType'];

export interface PersistedRecord {
  connectionId: string;
  recordType: RecordType;
  id: string;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
}

export interface ConnectionRecord extends PersistedRecord {
  recordType: 'connection';
  aggregatorLfdi: string;
}

export interface ConnectionIdentityRecord extends PersistedRecord {
  recordType: 'connection-identity';
  aggregatorLfdi: string;
}

export interface DeviceRecord extends PersistedRecord {
  recordType: 'device';
  lFDI: string;
  token: string;
  assignedProgramIds: string[];
}

export interface AssignmentRecord extends PersistedRecord {
  recordType: 'assignment';
  programId: string;
  targetLfdi: string;
}

export interface StoredSetting {
  opModFixedPFInjectW?: DERControlBase['opModFixedPFInjectW'];
  curve?: DERCurve & { token: string };
}

export interface ResponseTargetRecord extends PersistedRecord {
  recordType: 'response-target';
  expiresAt: number;
  legacy?: boolean;
}

export interface ProgramRecord extends PersistedRecord {
  controlRevision?: number;
  defaultControl?: StoredSetting & { mRID: string };
  recordType: 'program';
  mRID: string;
  token: string;
  primacy: number;
}

export interface ControlRecord extends PersistedRecord, StoredSetting {
  recordType: 'control';
  programToken?: string;
  programId: string;
  mRID: string;
  creationTime: number;
  start: number;
  duration: number;
  currentStatus: number;
  responseRequired: string;
  opModConnect?: boolean;
  opModMaxLimW?: number;
  opModFixedW?: number;
  completedAt?: number;
}

export interface ExchangeRecord extends PersistedRecord {
  recordType: 'response' | 'telemetry' | 'evidence';
  deviceLfdi?: string;
  subject?: string;
  category: string;
  xml?: string;
  details?: Record<string, unknown>;
}

/** A MirrorUsagePoint a client registered; `id` is its mRID. */
export interface MirrorRecord extends PersistedRecord {
  recordType: 'mirror';
  mRID: string;
  token: string;
  deviceLfdi: string;
  description?: string;
  roleFlags?: string;
  serviceCategoryKind?: number;
  status?: number;
  readings: Array<MirrorMeterReadingDefinition & { latest?: Reading }>;
}

/** The latest document of each DER resource for one device; `id` is its LFDI. */
export interface DerReportRecord extends PersistedRecord {
  recordType: 'der-status' | 'der-availability' | 'der-capability' | 'der-settings';
  xml: string;
}

export type DerStatusRecord = DerReportRecord & { recordType: 'der-status' };

export type PartnerRecord =
  | MirrorRecord
  | DerReportRecord
  | ConnectionRecord
  | ConnectionIdentityRecord
  | DeviceRecord
  | AssignmentRecord
  | ProgramRecord
  | ControlRecord
  | ResponseTargetRecord
  | ExchangeRecord;

export interface PutOptions {
  ifAbsent?: boolean;
  ifMatches?: ControlRecord | ProgramRecord;
  ifProgram?: ProgramRecord;
}

export interface PartnerPersistence {
  get<T extends PartnerRecord>(connectionId: string, recordType: T['recordType'], id: string): Promise<T | undefined>;
  list<T extends PartnerRecord>(connectionId: string, recordType: T['recordType']): Promise<T[]>;
  put(record: PartnerRecord, options?: PutOptions): Promise<boolean>;
  delete(connectionId: string, recordType: RecordType, id: string, ifTargetLfdi?: string): Promise<boolean>;
  deleteUnassignedProgram(program: ProgramRecord): Promise<boolean>;
  deleteProgramControl(control: ControlRecord): Promise<void>;
  createConnectionWithIdentity(connection: ConnectionRecord, identity: ConnectionIdentityRecord): Promise<boolean>;
  authorizeConnectionIdentity(identity: ConnectionIdentityRecord): Promise<boolean>;
  revokeConnectionIdentity(connectionId: string, aggregatorLfdi: string): Promise<void>;
  findConnectionByAggregatorLfdi(aggregatorLfdi: string): Promise<ConnectionRecord | undefined>;
}

export interface RetentionPolicy {
  historySeconds: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { historySeconds: 30 * 24 * 60 * 60 };
