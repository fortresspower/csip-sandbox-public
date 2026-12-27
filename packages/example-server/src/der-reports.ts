import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { parseDERStatus } from '@fortress-csip/protocol';

const NS = 'urn:ieee:std:2030.5:ns';
const parser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, parseTagValue: false,
  ignoreDeclaration: true, ignorePiTags: true,
});

type Node = Record<string, unknown>;
type Check = (text: string) => boolean;
interface Sequence {
  fields: Record<string, Check | Sequence>;
  required: string[];
}

function integer(min: bigint, max: bigint): Check {
  return text => {
    if (!/^[+-]?\d+$/.test(text)) return false;
    const value = BigInt(text);
    return value >= min && value <= max;
  };
}

const int8 = integer(-128n, 127n);
const uint8 = integer(0n, 255n);
const int16 = integer(-32768n, 32767n);
const uint16 = integer(0n, 65535n);
const percent = integer(0n, 10000n);
const uint32 = integer(0n, 4294967295n);
const time = integer(-(2n ** 63n), 2n ** 63n - 1n);
const modes: Check = text => /^(?:[0-9a-f]{2}){1,4}$/i.test(text);
const signed = { fields: { multiplier: int8, value: int16 }, required: ['multiplier', 'value'] };
const unsigned = { fields: { multiplier: int8, value: uint16 }, required: ['multiplier', 'value'] };

function powerFactor(displacement: Check): Sequence {
  return { fields: { displacement, multiplier: int8 }, required: ['displacement', 'multiplier'] };
}

const factor = powerFactor(uint16);
// CSIP also uses negative displacement for under-excited power factors.
const underExcited = powerFactor(integer(-32768n, 65535n));

// Object key order follows the IEEE 2030.5-2018 sequences, including the DER links.
export const derReports = [
  { path: 'availability', root: 'DERAvailability', validate: report('DERAvailability', {
    required: ['readingTime'],
    fields: {
      availabilityDuration: uint32, maxChargeDuration: uint32, readingTime: time,
      reserveChargePercent: percent, reservePercent: percent, statVarAvail: signed, statWAvail: signed,
    },
  }) },
  { path: 'capability', root: 'DERCapability', validate: report('DERCapability', {
    required: ['modesSupported', 'rtgMaxW', 'type'],
    fields: {
      modesSupported: modes, rtgAbnormalCategory: uint8, rtgMaxA: unsigned, rtgMaxAh: unsigned,
      rtgMaxChargeRateVA: unsigned, rtgMaxChargeRateW: signed, rtgMaxDischargeRateVA: unsigned,
      rtgMaxDischargeRateW: signed, rtgMaxV: unsigned, rtgMaxVA: unsigned, rtgMaxVar: signed,
      rtgMaxVarNeg: signed, rtgMaxW: signed, rtgMaxWh: unsigned, rtgMinPFOverExcited: factor,
      rtgMinPFUnderExcited: underExcited, rtgMinV: unsigned, rtgNormalCategory: uint8,
      rtgOverExcitedPF: factor, rtgOverExcitedW: signed, rtgReactiveSusceptance: unsigned,
      rtgUnderExcitedPF: underExcited, rtgUnderExcitedW: signed, rtgVNom: unsigned, type: uint8,
    },
  }) },
  { path: 'settings', root: 'DERSettings', validate: report('DERSettings', {
    required: ['setGradW', 'setMaxW', 'updatedTime'],
    fields: {
      modesEnabled: modes, setESDelay: uint32, setESHighFreq: uint16, setESHighVolt: int16,
      setESLowFreq: uint16, setESLowVolt: int16, setESRampTms: uint32, setESRandomDelay: uint32, setGradW: uint16,
      setMaxA: unsigned, setMaxAh: unsigned, setMaxChargeRateVA: unsigned, setMaxChargeRateW: signed,
      setMaxDischargeRateVA: unsigned, setMaxDischargeRateW: signed, setMaxV: unsigned, setMaxVA: unsigned,
      setMaxVar: signed, setMaxVarNeg: signed, setMaxW: signed, setMaxWh: unsigned,
      setMinPFOverExcited: factor, setMinPFUnderExcited: underExcited, setMinV: unsigned,
      setSoftGradW: uint16, setVNom: unsigned, setVRef: unsigned, setVRefOfs: unsigned, updatedTime: time,
    },
  }) },
  { path: 'status', root: 'DERStatus', validate(xml: string) {
    try { parseDERStatus(xml); } catch { parseDERStatus(xml, { encoding: 'standard' }); }
  } },
] as const;

// The telemetry publisher still sends scalar ratings in serializer order.
const scalar: Check = text => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) && Number.isFinite(Number(text));
const legacy: Sequence = {
  required: [],
  fields: {
    rtgMaxW: scalar, rtgMaxWh: scalar, rtgMaxAh: scalar,
    rtgMaxChargeRateW: scalar, rtgMaxDischargeRateW: scalar,
  },
};

function element(node: Node, inherited: Record<string, string>) {
  const tag = Object.keys(node)[0];
  const names = tag.split(':');
  const scope = { ...inherited, ...node[':@'] as Record<string, string> };
  const ns = scope[names.length === 1 ? '@_xmlns' : '@_xmlns:' + names[0]];
  if (!ns || names.length > 2) throw new Error(`invalid namespace on ${tag}`);
  return { name: names.at(-1)!, ns, scope, children: node[tag] as Node[] };
}

function sequence(parent: ReturnType<typeof element>, schema: Sequence) {
  const order = Object.keys(schema.fields);
  const missing = new Set(schema.required);
  let last = -1;
  for (const node of parent.children) {
    if ('#text' in node) throw new Error(`${parent.name} requires child elements`);
    const child = element(node, parent.scope);
    const index = order.indexOf(child.name);
    if (child.ns !== parent.ns) {
      if (index < 0) continue;
      throw new Error(`invalid namespace on ${child.name}`);
    }
    if (index < 0) throw new Error(`unknown ${parent.name} element ${child.name}`);
    if (index <= last) throw new Error(`duplicate or out-of-order ${child.name} in ${parent.name}`);
    last = index;
    missing.delete(child.name);
    const check = schema.fields[child.name];
    if (typeof check !== 'function') sequence(child, check);
    else {
      const text = child.children[0]?.['#text'];
      if (child.children.length !== 1 || typeof text !== 'string' || !check(text)) {
        throw new Error(`invalid ${parent.name}.${child.name}`);
      }
    }
  }
  if (missing.size) throw new Error(`${parent.name} requires ${[...missing].join(', ')}`);
}

function report(root: string, schema: Sequence) {
  return (xml: string) => {
    let nodes: Node[];
    try {
      if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error();
      nodes = parser.parse(xml);
    } catch {
      throw new Error(`malformed ${root} XML`);
    }
    if (nodes.length !== 1) throw new Error(`expected one ${root}`);
    const document = element(nodes[0], {});
    if (document.name !== root) throw new Error(`expected ${root}`);
    if (document.ns !== NS) throw new Error(`invalid namespace on ${root}`);
    const plain = root === 'DERCapability' && isPlainCapability(document);
    sequence(document, plain ? legacy : schema);
  };
}

function isPlainCapability(document: ReturnType<typeof element>): boolean {
  // The client also serializes an empty capability object.
  if (!document.children.length) return true;
  let rating = false;
  for (const node of document.children) {
    if ('#text' in node) return false;
    const child = element(node, document.scope);
    if (child.ns !== NS) continue;
    if (!Object.hasOwn(legacy.fields, child.name)
      || child.children.length !== 1 || !('#text' in child.children[0])) return false;
    rating = true;
  }
  return rating;
}
