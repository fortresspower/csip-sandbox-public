import { promises as dns, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import {
  CsipConfigurationError,
  type CsipTlsMaterial,
  type CsipTransportOptions,
  type DnsResolver,
} from './types.js';

const blockedAddresses = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv6');
}

export const defaultResolver: DnsResolver = async (hostname) =>
  (await dns.lookup(hostname, { all: true, verbatim: true }))
    .map((entry: LookupAddress) => entry.address);

function hasBytes(value: Uint8Array | undefined): value is Uint8Array {
  return value !== undefined && value.byteLength > 0;
}

export function validateTls(
  tls: CsipTlsMaterial | undefined,
  environment: CsipTransportOptions['environment'],
  baseUrl: URL,
  serverTrust: CsipTransportOptions['serverTrust'],
): asserts tls is CsipTlsMaterial {
  if (serverTrust !== undefined) {
    if (serverTrust.kind !== 'connection-ca') {
      throw new CsipConfigurationError('serverTrust kind must be connection-ca');
    }
    let trustUrl: URL;
    try {
      trustUrl = new URL(serverTrust.origin);
    } catch {
      throw new CsipConfigurationError('serverTrust origin must be a valid HTTPS URL');
    }
    if (trustUrl.protocol !== 'https:' || baseUrl.protocol !== 'https:') {
      throw new CsipConfigurationError('serverTrust requires HTTPS for both policy and base URL');
    }
    // URL normalization permits equivalent spellings, never a different origin.
    if (trustUrl.origin !== new URL(baseUrl).origin) {
      throw new CsipConfigurationError(`serverTrust origin must match expected origin ${baseUrl.origin}`);
    }
  }
  if (!tls || !hasBytes(tls.certificate) || !hasBytes(tls.privateKey)) {
    throw new CsipConfigurationError(
      'HTTPS connections require a client certificate chain and matching private key',
    );
  }
  if (environment === 'deployed' && serverTrust === undefined && tls.certificateAuthorities !== undefined) {
    throw new CsipConfigurationError(
      'custom CA certificates require an explicit serverTrust policy or local-test fixture; deployed connections otherwise use system server trust',
    );
  }
  // An explicit policy must never fall back to system roots when its CA is omitted.
  if (serverTrust !== undefined && tls.certificateAuthorities === undefined) {
    throw new CsipConfigurationError('serverTrust requires non-empty custom CA certificates');
  }
  if (
    tls.certificateAuthorities !== undefined
    && (tls.certificateAuthorities.length === 0
      || tls.certificateAuthorities.some((authority) => !hasBytes(authority)))
  ) {
    throw new CsipConfigurationError('custom CA certificates must be non-empty');
  }
}

export function isLoopback(address: string): boolean {
  if (isIP(address) === 4) return address.startsWith('127.');
  const normalized = address.toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  return mapped ? mapped.startsWith('127.') : false;
}

export function isBlocked(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mapped) return blockedAddresses.check(mapped, 'ipv4');
  return blockedAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
