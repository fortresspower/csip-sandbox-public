import { tryNormalizeLfdi } from './identity.js';
import { CsipDiscoveryError, type ResourceClient } from './resource-client.js';
import type { CsipEndDevice } from './wire-types.js';

export function deviceHref(resources: ResourceClient, href: string) {
  if (!href || /[\s\\]|%(?![\da-f]{2})/i.test(href)) {
    throw new CsipDiscoveryError('invalid device link');
  }
  return resources.canonicalHref(href);
}

export function indexEndDevices(resources: ResourceClient, devices: readonly CsipEndDevice[]) {
  const byLfdi = new Map<string, CsipEndDevice>();
  const invalidLFDIs: string[] = [];
  for (const device of devices) {
    const id = tryNormalizeLfdi(device.lFDI);
    if (!id) invalidLFDIs.push(device.lFDI);
    else {
      if (byLfdi.has(id)) throw new CsipDiscoveryError(`EndDeviceList contains duplicate LFDI ${id}`);
      byLfdi.set(id, device);
    }
  }
  function classify(id: string) {
    const device = byLfdi.get(id);
    if (!device) return invalidLFDIs.length ? 'unreadable-identity' as const : 'gone' as const;
    if (device.href?.trim()) {
      try {
        for (const link of [device.href, device.FunctionSetAssignmentsListLink, device.DERListLink]) {
          if (link === undefined) continue;
          deviceHref(resources, link);
        }
        return device;
      } catch { /* The identity is still usable for matching. */ }
    }
    return 'invalid-link' as const;
  }
  return { byLfdi, invalidLFDIs, classify };
}
