import type { CsipDerStatusEncoding, CsipUomCode } from './wire-types.js';

export interface TelemetryStatusSample {
  operationalMode?: number;
  connectionStatus?: number;
  alarms?: number;
  stateOfChargePercent?: number;
  storageConnectionStatus?: number;
  /** IEEE 2030.5 LocalControlModeStatusType value (UInt8): 0 local control, 1 remote control. */
  localControlModeStatus?: number;
  /** IEEE 2030.5 ManufacturerStatusType value: up to six characters, sent as given. */
  manufacturerStatus?: string;
  /** IEEE 2030.5 InverterStatusType value (UInt8), for generation. */
  inverterStatus?: number;
  /** IEEE 2030.5 StorageModeStatusType value (UInt8): 0 charging, 1 discharging, 2 holding. */
  storageModeStatus?: number;
}

export interface TelemetryCapabilitySample {
  maxPowerW?: number;
  maxEnergyWh?: number;
  maxAmpHours?: number;
  maxChargeW?: number;
  maxDischargeW?: number;
}

export interface ExtensionTelemetryPoint {
  mRID: `fortress:${string}`;
  value: number;
  uom: CsipUomCode;
  powerOfTenMultiplier?: number;
}

/** Standard meter values. With registered reading routes each one is published on its own Location. */
export type TelemetryMeterField = 'activePowerW' | 'reactivePowerVar' | 'frequencyHz' | 'voltageV';

export interface TelemetrySample {
  /** Measurement time, in seconds, for every part without its own entry in `timestamps`. */
  timestamp: number;
  activePowerW?: number;
  reactivePowerVar?: number;
  frequencyHz?: number;
  voltageV?: number;
  status?: TelemetryStatusSample;
  capability?: TelemetryCapabilitySample;
  extensions?: ExtensionTelemetryPoint[];
  /** Measurement time of an individual meter value or of the status, when it differs from `timestamp`. */
  timestamps?: Partial<Record<TelemetryMeterField | 'status', number>>;
}

export interface TelemetrySource {
  read(lFDI: string): Promise<TelemetrySample>;
  /** Optional batch path. Per-device failures are returned as Error values. */
  readMany?(lFDIs: readonly string[]): Promise<ReadonlyMap<string, TelemetrySample | Error>>;
}

/** One registered MirrorUsagePoint carrying one reading type for one device. */
export interface TelemetryReadingRoute {
  field: TelemetryMeterField;
  /** Canonical Location of the registered MirrorUsagePoint. */
  href: string;
  usagePointMrid: string;
  readingMrid: string;
  /** The MirrorUsagePoint's advertised postRate, or 300 seconds when it advertises none. */
  intervalSeconds: number;
}

export interface TelemetryProfile {
  lFDI: string;
  /** Interval for the pre-provisioned standard MirrorUsagePoint, DERStatus and DERCapability. */
  intervalSeconds: number;
  rateClamped: boolean;
  /** Pre-provisioned standard MirrorUsagePoint. Absent when meter values use `readingRoutes`. */
  standardMupHref?: string;
  standardMupMrid?: string;
  /** Registered per-reading-type routes. When present, meter values are published only here. */
  readingRoutes?: TelemetryReadingRoute[];
  extensionMupHref?: string;
  extensionMupMrid?: string;
  extensionIntervalSeconds?: number;
  derStatusHref?: string;
  derCapabilityHref?: string;
  /**
   * DERStatus encoding. `legacy` (default) sends state of charge in whole percent and connect status as
   * a decimal number. `standard` follows IEEE 2030.5: hundredths of a percent, HexBinary bit fields.
   */
  statusEncoding?: CsipDerStatusEncoding;
}

export interface TelemetryPublishResult {
  queued: number;
  sent: number;
  retryableFailures: number;
  quarantined: number;
  /** Jobs deferred without loss because the bounded retry queue had no capacity. */
  backpressured: number;
}

export interface TelemetryQuarantineEntry {
  lFDI: string;
  timestamp?: number;
  jobId?: string;
  reason: string;
}
