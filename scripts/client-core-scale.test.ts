import { expect, it } from 'vitest';
import { assertAssignments } from './client-core-scale.js';

it('requires a readable program for every expected device in the scale run', () => {
  const device = {
    lFDI: 'a'.repeat(40),
    programs: [{ mRID: 'shared-program', primacy: 1, controlListHref: '/controls' }],
  };
  const snapshot = { valid: true, devices: [device] };
  expect(() => assertAssignments(snapshot, 1)).not.toThrow();
  expect(() => assertAssignments({ ...snapshot, devices: [{ ...device, unresolved: 'unreadable' }] }, 1)).toThrow();
  expect(() => assertAssignments({ ...snapshot, devices: [{ ...device, programs: [] }] }, 1)).toThrow();
  expect(() => assertAssignments({ ...snapshot, unknownLFDIs: ['b'.repeat(40)] }, 1)).toThrow();
});
