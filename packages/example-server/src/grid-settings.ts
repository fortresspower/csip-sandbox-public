import { randomUUID } from 'node:crypto';
import type { DERControlBase, DERCurve } from '@fortress-csip/protocol';

type CurveInput = Omit<DERCurve, 'href' | 'creationTime' | 'curveType'> & { curveType?: number };
export type GridSetting =
  | { opModVoltVar: CurveInput }
  | { opModVoltWatt: CurveInput }
  | { opModFixedPFInjectW: NonNullable<DERControlBase['opModFixedPFInjectW']> };

export type EventSetting = GridSetting | { opModFixedW: number };

function fields(value: object, allowed: string[], name: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  const unexpected = Object.keys(value).find(key => !allowed.includes(key));
  if (unexpected !== undefined) throw new Error(`unexpected ${name} field: ${unexpected}`);
}

function integer(value: number | undefined, min: number, max: number, field: string): void {
  if (value === undefined || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer within ${min}..${max}`);
  }
}

export function checkGridMrid(value: string, field: string): void {
  if (typeof value !== 'string' || !/^(?:[a-fA-F0-9]{2}){1,16}$/.test(value)) {
    throw new Error(`${field} must contain 1..16 pairs of hex digits`);
  }
}

/** Curves are stored with their owner. Only the server chooses the link and creation time. */
export function checkedSetting(setting: EventSetting, creationTime: number, allowWatts: boolean) {
  if (Object.keys(setting).length !== 1) throw new Error('provide exactly one control mode');
  if ('opModFixedW' in setting) {
    if (!allowWatts) throw new Error('opModFixedW is only supported for events');
    if (!Number.isFinite(setting.opModFixedW) || Math.abs(setting.opModFixedW) > 5_000) {
      throw new Error('opModFixedW must be within -5000..5000 W');
    }
    return { opModFixedW: setting.opModFixedW };
  }
  if ('opModFixedPFInjectW' in setting) {
    const pf = setting.opModFixedPFInjectW;
    fields(pf, ['displacement', 'multiplier', 'excitation'], 'opModFixedPFInjectW');
    integer(pf.displacement, 0, 65535, 'displacement');
    integer(pf.multiplier, -9, 9, 'multiplier');
    if (pf.displacement > 10 ** -pf.multiplier) throw new Error('scaled displacement must be within 0..1');
    if (typeof pf.excitation !== 'boolean') throw new Error('excitation must be true or false');
    return { opModFixedPFInjectW: pf };
  }
  if (!('opModVoltVar' in setting || 'opModVoltWatt' in setting)) throw new Error('unsupported control mode');
  const voltVar = 'opModVoltVar' in setting;
  const curveType = voltVar ? 11 : 12;
  const curve = voltVar ? setting.opModVoltVar : setting.opModVoltWatt;
  const allowed = ['mRID', 'curveType', 'xMultiplier', 'yMultiplier', 'yRefType', 'CurveData', 'openLoopTms'];
  if (voltVar) allowed.push('autonomousVRefEnable', 'autonomousVRefTimeConstant');
  fields(curve, allowed, 'DERCurve');
  if (curve.openLoopTms !== undefined) integer(curve.openLoopTms, 0, 65535, 'openLoopTms');
  if (curve.autonomousVRefEnable !== undefined && typeof curve.autonomousVRefEnable !== 'boolean') {
    throw new Error('autonomousVRefEnable must be true or false');
  }
  if (curve.autonomousVRefEnable || curve.autonomousVRefTimeConstant !== undefined) {
    integer(curve.autonomousVRefTimeConstant, 0, 2 ** 32 - 1, 'autonomousVRefTimeConstant');
  }
  checkGridMrid(curve.mRID, 'curve mRID');
  if (curve.curveType !== undefined && curve.curveType !== curveType) throw new Error(`curveType must be ${curveType}`);
  integer(curve.xMultiplier, -9, 9, 'xMultiplier');
  integer(curve.yMultiplier, -9, 9, 'yMultiplier');
  const references = voltVar ? [1, 2, 3] : [1, 7];
  if (!references.includes(curve.yRefType)) throw new Error(`yRefType must be one of ${references.join(', ')}`);
  if (!Array.isArray(curve.CurveData) || curve.CurveData.length < 1 || curve.CurveData.length > 10) {
    throw new Error('CurveData requires 1..10 points');
  }
  let previous = -1;
  for (const point of curve.CurveData) {
    fields(point, ['xvalue', 'yvalue'], 'CurveData');
    integer(point.xvalue, 0, 2 ** 31 - 1, 'xvalue');
    integer(point.yvalue, -(2 ** 31), 2 ** 31 - 1, 'yvalue');
    if (point.xvalue <= previous) throw new Error('CurveData xvalue must increase strictly');
    previous = point.xvalue;
    if ((!voltVar && point.yvalue < 0) || Math.abs(point.yvalue) > 10 ** (2 - curve.yMultiplier)) {
      throw new Error(`scaled yvalue must be within ${voltVar ? -100 : 0}..100`);
    }
  }
  return { curve: { ...curve, creationTime, curveType, token: randomUUID() } };
}
