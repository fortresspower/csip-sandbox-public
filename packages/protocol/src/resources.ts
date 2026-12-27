import type { UomCode } from './uom.js';

export interface Sep2List<T> {
  all: number;
  /** When true, all is only the size of this page. */
  allOmitted?: boolean;
  results: number;
  items: T[];
  pollRate?: number;
  nextHref?: string;
}

export interface DeviceCapability {
  pollRate: number;
  EndDeviceListLink?: string;
  MirrorUsagePointListLink?: string;
  TimeLink?: string;
}

export interface EndDevice {
  href?: string;
  lFDI: string;
  FunctionSetAssignmentsListLink?: string;
  DERListLink?: string;
}

export interface FunctionSetAssignments {
  href?: string;
  mRID: string;
  DERProgramListLink?: string;
}

export interface DERProgram {
  href?: string;
  mRID: string;
  primacy: number;
  DERControlListLink?: string;
  DefaultDERControlLink?: string;
  /** Address of the program's DERCurveList. Left out when the program has no usable link. */
  DERCurveListLink?: string;
}

export interface DERCurve {
  href?: string;
  mRID: string;
  creationTime: number;
  CurveData: Array<{ xvalue: number; yvalue: number }>;
  curveType: number;
  autonomousVRefEnable?: boolean;
  autonomousVRefTimeConstant?: number;
  openLoopTms?: number;
  xMultiplier: number;
  yMultiplier: number;
  yRefType: number;
}

export interface DefaultDERControl {
  href?: string;
  mRID: string;
  DERControlBase: DERControlBase;
}

export interface DERControlBase {
  opModFixedPFInjectW?: { displacement: number; excitation: boolean; multiplier: number };
  opModVoltVar?: string;
  opModVoltWatt?: string;
  opModConnect?: boolean;   // BASIC-009
  opModMaxLimW?: number;    // BASIC-010, watts ceiling
  /** Hundredths of a percent of setMaxChargeRateW (negative) or setMaxW or setMaxDischargeRateW (positive). */
  opModFixedW?: number;
}

export interface EventStatus {
  currentStatus: number;
  dateTime?: number;
  potentiallySuperseded?: boolean;
  potentiallySupersededTime?: number;
}
export interface DateTimeInterval { start: number; duration: number; }

export interface DERControl {
  href?: string;
  replyTo?: string;
  responseRequired: string;
  mRID: string;
  creationTime: number;
  EventStatus: EventStatus;
  interval: DateTimeInterval;
  randomizeStart?: number;
  randomizeDuration?: number;
  DERControlBase: DERControlBase;
}

export type ResponseStatus =
  | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14
  | 252 | 253 | 254;
export interface DERControlResponse { createdDateTime: number; endDeviceLFDI: string; status: ResponseStatus; subject: string; }

/**
 * `dateTime` records when the state applied. Standard encoding requires it, while legacy
 * documents may omit it.
 */
export interface StatusValue<T = number> { dateTime?: number; value: T; }
export type PercentType = StatusValue;   // hundredths of a percent in spec; legacy encoding uses whole %
export interface DERStatus {
  readingTime: number;
  operationalModeStatus?: StatusValue;
  genConnectStatus?: StatusValue;
  alarmStatus?: { value: number };
  stateOfChargeStatus?: PercentType;   // storage only
  storConnectStatus?: StatusValue;
  localControlModeStatus?: StatusValue;          // UInt8: 0 local, 1 remote
  manufacturerStatus?: StatusValue<string>;      // String6
  inverterStatus?: StatusValue;                  // UInt8, generation
  storageModeStatus?: StatusValue;               // UInt8, storage
}

/**
 * `legacy` (default) is the sandbox's original DERStatus document: decimal connect status and alarm
 * values, the original five fields in their original order, and any newer fields after them.
 * `standard` follows the IEEE 2030.5-2018 schema: schema element order and HexBinary connect
 * status and alarm values. Values are serialized as given; callers choose their scale.
 */
export type DERStatusEncoding = 'legacy' | 'standard';
export function isStorageDERStatus(s: DERStatus): boolean {
  return s.stateOfChargeStatus !== undefined;
}

export interface DERCapability {
  rtgMaxW?: number; rtgMaxWh?: number; rtgMaxAh?: number;
  rtgMaxChargeRateW?: number; rtgMaxDischargeRateW?: number;
}

export interface DER {
  href?: string;
  DERStatusLink?: string;
  DERCapabilityLink?: string;
}

export interface ReadingType {
  uom: UomCode;
  kind?: number;
  dataQualifier?: number;     // 0 none, 2 average, 8 max, 9 min, 12 instantaneous
  flowDirection?: number;     // 1 forward, 19 reverse
  phase?: number;             // PhaseCode, e.g. 129 phase A to neutral
  powerOfTenMultiplier?: number;
  mRID?: string;              // carries fortress:* convention for extension points
}

export interface Reading { timePeriod: { start: number; duration: number }; value: number; }
export interface MirrorMeterReading { mRID: string; description?: string; ReadingType: ReadingType; Reading: Reading; }
/** A MirrorMeterReading that defines a reading without carrying an observation. */
export interface MirrorMeterReadingDefinition { mRID: string; description?: string; ReadingType: ReadingType; }
export interface MirrorUsagePoint {
  href?: string;
  mRID: string;
  description?: string;
  roleFlags?: string;
  serviceCategoryKind?: number;
  status?: number;
  postRate?: number;
  deviceLFDI: string;
  /** Readings that carry an observation. */
  MirrorMeterReadings: MirrorMeterReading[];
  /** Definition-only readings (no Reading element). Absent when there are none. */
  MirrorMeterReadingDefinitions?: MirrorMeterReadingDefinition[];
}

export interface ParsedReading { mRID: string; description?: string; uom: number; value: number; start: number; convention?: string; }
export interface MirrorMeterReadingListPage { items: MirrorMeterReading[]; all: number; results: number; nextHref?: string; }
export interface ParsedReadingPage { readings: ParsedReading[]; all: number; results: number; nextHref?: string; }
