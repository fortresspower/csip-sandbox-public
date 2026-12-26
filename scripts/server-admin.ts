#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { GridSetting } from '../packages/example-server/src/grid-settings.js';
import { PartnerDomain } from '../packages/example-server/src/partner-domain.js';
import { DynamoPartnerPersistence } from '../packages/example-server/src/persistence/dynamodb.js';

type Output = (value: unknown) => void;

const gridModes = ['volt-var', 'fixed-pf', 'volt-watt'];
const options: Record<string, string[]> = {
  'connection create': ['aggregator-lfdi'],
  'connection rotate': ['aggregator-lfdi'],
  'connection revoke': ['aggregator-lfdi'],
  'device list': [],
  'program create': ['program', 'mrid', 'primacy'],
  'program remove': ['program'],
  'program recover': ['program'],
  'assignment move': ['program', 'device-token'],
  'assignment remove': ['program', 'device-token'],
  'control publish': ['program', 'mrid', 'start', 'duration', 'fixed-w', ...gridModes],
  'control cancel': ['program', 'mrid'],
  'default publish': ['program', 'mrid', ...gridModes],
  'default withdraw': ['program'],
};

function wantsHelp(argv: string[]): boolean {
  return !argv.length || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h');
}

export async function runAdminCommand(domain: PartnerDomain, argv: string[], output: Output = console.log): Promise<void> {
  if (wantsHelp(argv)) return output(usage());
  const [resource, action, ...rest] = argv;
  const allowed = options[`${resource} ${action}`];
  if (!allowed) throw new Error(usage());
  const flags = parseFlags(rest);
  for (const key of Object.keys(flags)) {
    if (key !== 'connection' && !allowed.includes(key)) throw new Error(`unexpected option --${key} for ${resource} ${action}`);
  }
  if (resource === 'connection' && action === 'create') {
    const connection = await domain.createConnection(required(flags, 'connection'), required(flags, 'aggregator-lfdi'));
    output({ connectionId: connection.connectionId, authorized: true });
    return;
  }
  if (resource === 'connection' && action === 'rotate') {
    const connection = await domain.rotateConnectionIdentity(
      required(flags, 'connection'),
      required(flags, 'aggregator-lfdi'),
    );
    output({ connectionId: connection.connectionId, authorized: true, rotated: true });
    return;
  }
  if (resource === 'connection' && action === 'revoke') {
    const connectionId = required(flags, 'connection');
    await domain.revokeConnectionIdentity(connectionId, required(flags, 'aggregator-lfdi'));
    output({ connectionId, revoked: true });
    return;
  }
  if (resource === 'program' && action === 'create') {
    const program = await domain.createProgram(
      required(flags, 'connection'),
      required(flags, 'program'),
      required(flags, 'mrid'),
      integer(flags.primacy ?? '0', 'primacy'),
    );
    output({ programId: program.id, mRID: program.mRID, token: program.token, primacy: program.primacy });
    return;
  }
  if (resource === 'device' && action === 'list') {
    const devices = await domain.devices(required(flags, 'connection'));
    output(devices.map((device) => ({
      token: device.token,
      href: `/sep2/r/${device.token}/device`,
      assignedProgramIds: device.assignedProgramIds,
    })));
    return;
  }
  if (resource === 'assignment') {
    const connectionId = required(flags, 'connection');
    const token = required(flags, 'device-token');
    const device = await domain.deviceByToken(connectionId, token);
    if (!device) throw new Error(`device token ${token} does not exist on connection ${connectionId}`);
    const programId = required(flags, 'program');
    if (action === 'move') await domain.moveAssignment(connectionId, programId, device.lFDI);
    else await domain.removeAssignment(connectionId, programId, device.lFDI);
    output({ connectionId, programId, deviceToken: token, assigned: action === 'move' });
    return;
  }
  const connectionId = required(flags, 'connection');
  const programId = required(flags, 'program');
  if (resource === 'program' && action === 'recover') {
    await domain.recoverProgramControls(connectionId, programId);
    return output({ connectionId, programId, cleanupComplete: true });
  }
  if (resource === 'program' && action === 'remove') {
    const removed = await domain.removeProgram(connectionId, programId);
    return output({ connectionId, programId, removed });
  }
  if (resource === 'default' && action === 'withdraw') {
    await domain.withdrawDefault(connectionId, programId);
    return output({ connectionId, programId, withdrawn: true });
  }
  const identity = { connectionId, programId, mRID: required(flags, 'mrid') };
  if (resource === 'control' && action === 'cancel') {
    const { currentStatus } = await domain.cancelControl(connectionId, programId, identity.mRID);
    return output({ ...identity, currentStatus });
  }
  const modes = [...gridModes, 'fixed-w'].filter(key => flags[key] !== undefined);
  if (modes.length !== 1) throw new Error('supply exactly one control mode');
  const mode = modes[0];
  if (resource === 'default') {
    await domain.publishDefault({ ...identity, ...gridSetting(mode, flags[mode]) });
    return output({ ...identity, published: true });
  }
  const now = Math.floor(Date.now() / 1_000);
  const control = await domain.publishControl({
    ...identity,
    start: integer(flags.start ?? String(now), 'start'),
    duration: integer(flags.duration ?? '300', 'duration'),
    ...(mode === 'fixed-w' ? { opModFixedW: number(required(flags, mode), mode) } : gridSetting(mode, flags[mode])),
  });
  output({ ...identity, start: control.start, duration: control.duration });
}

function gridSetting(mode: string, json: string): GridSetting {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(`--${mode} requires valid JSON`);
  }
  // The domain checks the same fields and ranges for CLI and programmatic callers.
  if (mode === 'fixed-pf') return { opModFixedPFInjectW: value };
  if (mode === 'volt-var') return { opModVoltVar: value };
  return { opModVoltWatt: value };
}

async function main(): Promise<void> {
  if (wantsHelp(process.argv.slice(2))) return console.log(usage());
  const tableName = process.env.CSIP_DYNAMODB_TABLE;
  if (!tableName) throw new Error('CSIP_DYNAMODB_TABLE is required');
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const domain = new PartnerDomain({ persistence: new DynamoPartnerPersistence({ client, tableName }) });
  await runAdminCommand(domain, process.argv.slice(2), (value) => console.log(JSON.stringify(value, null, 2)));
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = Object.create(null);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) throw new Error(`invalid option near ${flag ?? '(end)'}\n${usage()}`);
    const name = flag.slice(2);
    if (flags[name] !== undefined) throw new Error(`option --${name} was supplied more than once`);
    flags[name] = value;
  }
  return flags;
}

function required(flags: Record<string, string>, name: string): string {
  const value = flags[name];
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function number(value: string, name: string): number {
  const parsed = Number(value);
  if (!value.trim() || !Number.isFinite(parsed)) throw new Error(`--${name} must be finite`);
  return parsed;
}

function integer(value: string, name: string): number {
  const parsed = number(value, name);
  if (!Number.isSafeInteger(parsed)) throw new Error(`--${name} must be a safe integer`);
  return parsed;
}

function usage(): string {
  return [
    'Usage:',
    '  server-admin connection create --connection ID --aggregator-lfdi HEX',
    '  server-admin connection rotate --connection ID --aggregator-lfdi HEX',
    '  server-admin connection revoke --connection ID --aggregator-lfdi HEX',
    '  server-admin program create --connection ID --program ID --mrid MRID [--primacy N]',
    '  server-admin device list --connection ID',
    '  server-admin assignment move|remove --connection ID --program ID --device-token TOKEN',
    '  server-admin program remove --connection ID --program ID  (unassign first)',
    '  server-admin program recover --connection ID --program ID  (clean up orphaned controls only)',
    'If removal may have succeeded, use program recover. Repeating program remove can delete a replacement program.',
    '  server-admin control publish --connection ID --program ID --mrid MRID [--start EPOCH] [--duration 1..900] MODE',
    '  server-admin control cancel --connection ID --program ID --mrid MRID',
    '  server-admin default publish --connection ID --program ID --mrid MRID MODE',
    '  server-admin default withdraw --connection ID --program ID',
    'Choose one MODE. Grid mRIDs contain 1..16 pairs of hex digits.',
    '  --fixed-w -10000..10000  (integer, 0.01% units, events only)',
    '    Negative charges relative to the maximum charge rate.',
    '    Positive delivers relative to maximum power or the maximum discharge rate.',
    '  --fixed-pf JSON  e.g. {"displacement":950,"multiplier":-3,"excitation":false}',
    '  --volt-var JSON (type 11) or --volt-watt JSON (type 12). Example curve with integer points',
    '  {"mRID":"BB01","xMultiplier":0,"yMultiplier":0,"yRefType":1,"CurveData":[{"xvalue":105,"yvalue":100},{"xvalue":110,"yvalue":0}]}',
    'Optional curve fields include openLoopTms and, for Volt-VAR, autonomousVRefEnable and autonomousVRefTimeConstant.',
    'Use 1..10 increasing x values. yRefType is 1/2/3 for Volt-VAR or 1/7 for Volt-Watt.',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
