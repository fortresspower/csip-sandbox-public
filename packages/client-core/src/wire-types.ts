/** Client-core-owned CSIP wire shapes. The release declarations never depend on the protocol workspace. */
export type CsipUomCode = 0 | 5 | 29 | 33 | 38 | 61 | 63 | 65 | 72;

export interface CsipDeviceCapability {
  pollRate: number;
  EndDeviceListLink?: string;
  MirrorUsagePointListLink?: string;
  TimeLink?: string;
}

export interface CsipEndDevice {
  href?: string;
  lFDI: string;
  FunctionSetAssignmentsListLink?: string;
  DERListLink?: string;
}

export interface CsipFunctionSetAssignments {
  href?: string;
  mRID: string;
  DERProgramListLink?: string;
}

export interface CsipDerProgram {
  href?: string;
  mRID: string;
  primacy: number;
  DERControlListLink?: string;
  DefaultDERControlLink?: string;
  /** Address of the program's DERCurveList, for `ResourceClient.derCurves()`. Left out when the program has no usable link. */
  DERCurveListLink?: string;
  listPollRate?: number;
}

export interface CsipDerCurve {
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

export interface CsipDefaultDerControl {
  href?: string;
  mRID: string;
  DERControlBase: CsipDerControlBase;
}

export interface CsipDerControlBase {
  opModFixedPFInjectW?: { displacement: number; excitation: boolean; multiplier: number };
  opModVoltVar?: string;
  opModVoltWatt?: string;
  opModConnect?: boolean;
  opModMaxLimW?: number;
  opModFixedW?: number;
}

export interface CsipEventStatus {
  currentStatus: number;
  dateTime?: number;
  potentiallySuperseded?: boolean;
  potentiallySupersededTime?: number;
}

export interface CsipDateTimeInterval {
  start: number;
  duration: number;
}

export interface CsipDerControl {
  href?: string;
  replyTo?: string;
  responseRequired: string;
  mRID: string;
  creationTime: number;
  EventStatus: CsipEventStatus;
  interval: CsipDateTimeInterval;
  randomizeStart?: number;
  randomizeDuration?: number;
  DERControlBase: CsipDerControlBase;
}

export type CsipResponseStatus =
  | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14
  | 252 | 253 | 254;

export interface CsipDerControlResponse {
  createdDateTime: number;
  endDeviceLFDI: string;
  status: CsipResponseStatus;
  subject: string;
}

/** IEEE 2030.5 status value; `dateTime` is the time the state applied. */
export interface CsipStatusValue<T = number> {
  dateTime?: number;
  value: T;
}

export interface CsipDerStatus {
  readingTime: number;
  operationalModeStatus?: CsipStatusValue;
  genConnectStatus?: CsipStatusValue;
  alarmStatus?: { value: number };
  stateOfChargeStatus?: CsipStatusValue;
  storConnectStatus?: CsipStatusValue;
  localControlModeStatus?: CsipStatusValue;
  manufacturerStatus?: CsipStatusValue<string>;
  inverterStatus?: CsipStatusValue;
  storageModeStatus?: CsipStatusValue;
}

/** `legacy` is the original sandbox DERStatus document; `standard` is the IEEE 2030.5-2018 schema form. */
export type CsipDerStatusEncoding = 'legacy' | 'standard';

export interface CsipDerCapability {
  rtgMaxW?: number;
  rtgMaxWh?: number;
  rtgMaxAh?: number;
  rtgMaxChargeRateW?: number;
  rtgMaxDischargeRateW?: number;
}

export interface CsipDer {
  href?: string;
  DERStatusLink?: string;
  DERCapabilityLink?: string;
}

export interface CsipReadingType {
  uom: CsipUomCode;
  kind?: number;
  dataQualifier?: number;
  flowDirection?: number;
  phase?: number;
  powerOfTenMultiplier?: number;
  mRID?: string;
}

export interface CsipReading {
  timePeriod: CsipDateTimeInterval;
  value: number;
}

export interface CsipMirrorMeterReading {
  mRID: string;
  description?: string;
  ReadingType: CsipReadingType;
  Reading: CsipReading;
}

/** A MirrorMeterReading that defines a reading without carrying an observation. */
export interface CsipMirrorMeterReadingDefinition {
  mRID: string;
  description?: string;
  ReadingType: CsipReadingType;
}

export interface CsipMirrorUsagePoint {
  href?: string;
  mRID: string;
  description?: string;
  roleFlags?: string;
  serviceCategoryKind?: number;
  status?: number;
  postRate?: number;
  deviceLFDI: string;
  MirrorMeterReadings: CsipMirrorMeterReading[];
  /** Definition-only readings (no Reading element). Absent when there are none. */
  MirrorMeterReadingDefinitions?: CsipMirrorMeterReadingDefinition[];
}
