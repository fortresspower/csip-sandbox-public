import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createCsipTransport as baseline } from '/tmp/package/dist/transport.js';
import { CsipTlsError, csipHelperStatus, stopCsipHelper } from '/tmp/package/dist/tls-helper/index.js';
import { peer, gcm, ccm, rsa, client, root, other, issue, material, authority, withNames, server } from './fixtures.mjs';

after(stopCsipHelper);
const aria = new Set('c05d c061 c057 c053 c05c c060 c056 c052 c051 c050'.split(' '));
let ordinary;
test('read the unmodified Node client offer', async t => {
  const p = await peer(t, { wire: true, suites: ccm + ':' + gcm });
  await p.transport(false, {}, baseline).get('/');
  assert.equal(p.sessions[0].suite, 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256');
  ordinary = p.offers[0].filter(id => !aria.has(id));
  assert(!ordinary.includes('c0ae'));
  console.log('Node', process.version, p.offers[0].join(' '));
});

const ec = 'TLS_ECDHE_ECDSA_WITH_AES_128_';
const large = issue(root, { bits: 4096 });
const rsaServer = issue(root, { bits: 2048 });
for (const ieee of [false, true]) {
  for (const [label, suites, expected, identity, version = 'TLSv1.2', user = client] of [
    ['GCM first', gcm + ':' + ccm, ec + 'GCM_SHA256'],
    ['CCM_8 first', ccm + ':' + gcm, ec + (ieee ? 'CCM_8' : 'GCM_SHA256')],
    ['CCM_8 only', ccm, ieee && ec + 'CCM_8'],
    ['GCM only', gcm, ec + 'GCM_SHA256'],
    ['TLS 1.3 EC', gcm, 'TLS_AES_256_GCM_SHA384', undefined, 'TLSv1.3'],
    ['TLS 1.3 RSA', rsa, 'TLS_AES_256_GCM_SHA384', rsaServer, 'TLSv1.3'],
    ['RSA GCM', rsa, 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256', rsaServer],
    ['RSA CBC', 'ECDHE-RSA-AES128-SHA256', 'TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA256', rsaServer],
    ['static RSA', 'AES128-GCM-SHA256', 'TLS_RSA_WITH_AES_128_GCM_SHA256', rsaServer],
    ['large client', rsa, 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256', rsaServer, 'TLSv1.2', large],
    ['weak RSA', rsa, false, issue(root, { bits: 1024 })],
    ['SHA1', gcm, false, issue(root, { hash: 'sha1' })],
    ['expired', gcm, false, issue(root, { expired: true })],
    ['TLS 1.1', 'ECDHE-ECDSA-AES128-SHA', false, undefined, 'TLSv1.1'],
    ['no common suite', 'ECDHE-ECDSA-AES256-CCM8', false],
    ['wrong client', gcm, false, undefined, 'TLSv1.2', issue(other)],
  ]) test('IEEE=' + ieee + ' ' + label, async t => {
    const p = await peer(t, { wire: true, suites, identity, version });
    const x = p.transport(ieee, { tls: material(user) });
    assert.equal(x.ieee2030_5, ieee);
    const result = x.get('/');
    if (expected) {
      const reply = await result;
      assert.equal(reply.status, 200);
      assert.deepEqual(p.sessions, [{ version, suite: expected, authorized: true,
        fingerprint: new X509Certificate(user.cert).fingerprint256 }]);
      assert.equal(reply.tls.suite, expected);
      assert.equal(reply.tls.version, version.replace('v', ''));
    } else {
      if (label === 'CCM_8 only') {
        await assert.rejects(result, { code: 'CSIP_TLS_FAILED', curlCode: 35,
          ieee2030_5: false, message: /CCM_8 is disabled/ });
      } else await assert.rejects(result, CsipTlsError);
    }
    assert.equal(p.requests.length, +!!expected);
    if (label === 'GCM first') console.log('IEEE', ieee, p.offers[0]?.join(' '));
    assert.deepEqual(p.versions, [['0304', '0303']]);
    assert.deepEqual(p.offers, [ieee ? [...ordinary, 'c0ae'] : ordinary]);
  });
}

test('signature algorithms and groups are never wider than Node', async t => {
  const p = await peer(t, { wire: true });
  await p.transport(false, {}, baseline).get('/');
  for (const ieee of [false, true]) await p.transport(ieee).get('/');
  const [node, ...offered] = p.lists;
  console.log('LISTS Node', JSON.stringify(node), 'helper', JSON.stringify(offered[0]));
  assert.deepEqual(offered[0], offered[1]);
  for (const name of ['signatures', 'groups']) {
    assert.deepEqual(offered[0][name].filter(id => !node[name].includes(id)), [], name);
  }
  for (const id of offered[0].certificateSignatures ?? []) assert(node.signatures.includes(id));
  // ECDSA P-256, RSA PKCS #1 and RSA-PSS with SHA-256, and the group P-256
  for (const id of ['0403', '0401', '0804']) assert(offered[0].signatures.includes(id));
  assert(offered[0].groups.includes('0017'));
});

for (const [name, identity, suites] of [['ECDSA', server, gcm], ['RSA', rsaServer, rsa]]) {
  for (const hash of ['SHA1', 'SHA256']) test('handshake signature ' + name + '+' + hash, async t => {
    const p = await peer(t, { identity, suites, sigalgs: name + '+' + hash });
    const accepted = hash === 'SHA256';
    const node = await p.transport(false, {}, baseline).get('/').then(() => true, () => false);
    assert.equal(node, accepted, 'Node reference');
    for (const ieee of [false, true]) {
      const n = p.requests.length;
      const result = p.transport(ieee).get('/');
      if (accepted) assert.equal((await result).status, 200);
      else await assert.rejects(result, CsipTlsError);
      assert.equal(p.requests.length, n + +accepted);
    }
  });
}

test('another process of the same user cannot read the helper', async t => {
  const p = await peer(t);
  await p.transport().get('/');
  const { pid } = csipHelperStatus();
  assert.notEqual(process.getuid(), 0);
  assert(readFileSync('/proc/' + pid + '/cmdline').length);
  for (const read of [() => readFileSync('/proc/' + pid + '/environ'), () => readFileSync('/proc/' + pid + '/mem'),
    () => readdirSync('/proc/' + pid + '/fd')]) assert.throws(read, { code: 'EACCES' });
});

for (const [name, issuer, reason] of [
  ['A', root], ['B', authority()], ['C', authority('', authority())],
  ['D', authority('extendedKeyUsage=critical,serverAuth,clientAuth'), 'critical EKU'],
  ['E', authority('nameConstraints=permitted;DNS:fixture.invalid'), 'name constraints'],
  ['F', authority('certificatePolicies=2.999.1\npolicyMappings=2.999.1:2.999.2'), 'policy mappings'],
  ['G', null, 'ok'], ['non-critical EKU', authority('extendedKeyUsage=serverAuth')],
]) test('intermediate policy ' + name, async t => {
  const identity = issue(issuer);
  const p = await peer(t, { identity, wire: true });
  for (const ieee of [true, false]) {
    const n = p.requests.length;
    const result = p.transport(ieee).get('/');
    if ((ieee && reason) || !issuer) {
      await assert.rejects(result, { code: 'CSIP_TLS_FAILED', reason, curlCode: issuer ? 42 : 60 });
      assert.equal(p.requests.length, n);
    } else {
      assert.equal((await result).status, 200);
      assert.equal(p.requests.length, n + 1);
    }
  }
  assert.equal(p.offers.length, 2);
});

test('same helper and transport recheck the renewed server chain before HTTP', async t => {
  const p = await peer(t, { wire: true });
  const transport = p.transport(true);
  await transport.get('/first');
  p.service.setSecureContext({ ...issue(authority('extendedKeyUsage=critical,serverAuth')), ca: root.cert });
  // The kept connection was checked with the old chain. Every new one is checked again.
  await transport.get('/kept');
  await assert.rejects(transport.request('DELETE', '/new'), { reason: 'critical EKU' });
  p.service.closeIdleConnections();
  await assert.rejects(transport.get('/second'), { reason: 'critical EKU' });
  p.service.setSecureContext({ ...issue(root), ca: root.cert });
  await transport.get('/third');
  assert.deepEqual(p.requests, ['GET /first', 'GET /kept', 'GET /third']);
  assert.equal(p.offers.length, 4);
});

// Every line is compared with the unmodified Node transport against the same peer.
const pem = (...list) => Buffer.concat(list.map(x => x.single));
const from = (leaf, ...sent) => ({ key: leaf.key, cert: pem(leaf, ...sent) });
const purpose = usage => ({ extensions: withNames('DNS:fixture.invalid') + '\nextendedKeyUsage=' + usage });
const middle = authority();
const upper = authority();
const lower = authority('', upper);
const viaMiddle = issue(middle), viaLower = issue(lower);
const forbidden = {
  EKU: authority('extendedKeyUsage=critical,serverAuth'),
  constraints: authority('nameConstraints=permitted;DNS:fixture.invalid'),
  mappings: authority('certificatePolicies=2.999.1\npolicyMappings=2.999.1:2.999.2'),
};
const fresh = authority('', null);
const crossed = authority('', root, { same: fresh });
const crossedLimited = authority('nameConstraints=permitted;DNS:fixture.invalid', root, { same: fresh });
const viaFresh = issue(fresh);
const oldName = authority('', null, { subject: '/CN=same-name' });
const newName = authority('', null, { subject: '/CN=same-name' });
const viaNew = issue(newName);
const clientRoot = authority('extendedKeyUsage=critical,clientAuth', null);
const anyRoot = authority('extendedKeyUsage=anyExtendedKeyUsage', null);
const serverRoot = authority('extendedKeyUsage=serverAuth', null);
const clientMiddle = authority('extendedKeyUsage=clientAuth');
const anyMiddle = authority('extendedKeyUsage=anyExtendedKeyUsage');
const weakRoot = authority('', null, { bits: 1024 });
const weakMiddle = authority('', root, { bits: 1024 });
const sha1Root = authority('', null, { hash: 'sha1' });
const sha1Middle = authority('', root, { hash: 'sha1' });
const expiredMiddle = authority('', root, { expired: true });
const expiredCross = authority('', root, { same: fresh, expired: true });
const notAuthority = issue(root, { extensions: 'basicConstraints=critical,CA:FALSE' });
writeFileSync(notAuthority.id + '.key', notAuthority.key, { mode: 0o600 });
const named = names => issue(root, { extensions: withNames(names) });
const noNames = subject => issue(root, { subject, extensions: 'basicConstraints=critical,CA:FALSE' });
const ok = true, no = false;
const chainCases = [
  // Label, server chain, bundle, Node and ordinary, IEEE
  ['direct leaf', from(server), [root], ok, ok],
  ['unknown issuer', from(issue(other)), [root], no, no],
  ['wrong name', from(named('DNS:wrong.invalid')), [root], no, no],
  ['expired leaf', from(issue(root, { expired: true })), [root], no, no],
  ['intermediate sent', from(viaMiddle, middle), [root], ok, ok],
  ['intermediate only in bundle', from(viaMiddle), [root, middle], ok, ok],
  ['intermediate missing', from(viaMiddle), [root], no, no],
  ['bundle is the intermediate', from(viaMiddle, middle), [middle], no, no],
  ['bundle is the intermediate, not sent', from(viaMiddle), [middle], no, no],
  ['bundle is the leaf', from(viaMiddle, middle), [viaMiddle], no, no],
  ['bundle is the direct leaf', from(server), [server], no, no],
  ['root sent along', from(viaMiddle, middle, root), [root], ok, ok],
  ['root sent along, unknown', from(viaMiddle, middle, root), [other], no, no],
  ['wrong order', from(viaLower, upper, lower), [root], ok, ok],
  ['wrong order with root first', from(viaLower, root, upper, lower), [root], ok, ok],
  ['unneeded extra', from(viaMiddle, middle, other, upper), [root], ok, ok],
  ['unneeded extra before the issuer', from(viaMiddle, other, middle), [root], ok, ok],
  ['cross-signed, old root', from(viaFresh, crossed), [root], ok, ok],
  ['cross-signed, new root', from(viaFresh, crossed), [fresh], ok, ok],
  ['cross-signed, both roots', from(viaFresh, crossed), [root, fresh], ok, ok],
  ['cross certificate alone in bundle', from(viaFresh), [crossed], no, no],
  ['expired cross certificate, new root', from(viaFresh, expiredCross), [root, fresh], ok, ok],
  ['two roots with one name, old first', from(viaNew), [oldName, newName], ok, ok],
  ['two roots with one name, new first', from(viaNew), [newName, oldName], ok, ok],
  ['two roots with one name, only old', from(viaNew), [oldName], no, no],
  ['expired intermediate', from(issue(expiredMiddle), expiredMiddle), [root], no, no],
  ['issuer is no authority', from(issue(notAuthority), notAuthority), [root], no, no],
  ...Object.entries(forbidden).flatMap(([name, issuer]) => {
    const leaf = issue(issuer);
    return [
      [name + ' sent', from(leaf, issuer), [root], ok, no],
      [name + ' only in bundle', from(leaf), [root, issuer], ok, no],
      [name + ' unused in message', from(viaMiddle, middle, issuer), [root], ok, ok],
      [name + ' unused in bundle', from(viaMiddle, middle), [root, issuer], ok, ok],
    ];
  }),
  ['limited cross certificate used', from(viaFresh, crossedLimited), [root], ok, no],
  ['limited cross certificate unused', from(viaFresh, crossedLimited), [fresh], ok, ok],
  ['leaf serverAuth', from(issue(root, purpose('serverAuth'))), [root], ok, ok],
  ['leaf any purpose', from(issue(root, purpose('anyExtendedKeyUsage'))), [root], no, no],
  ['leaf clientAuth', from(issue(root, purpose('clientAuth'))), [root], no, no],
  ['leaf any and serverAuth', from(issue(root, purpose('anyExtendedKeyUsage,serverAuth'))), [root], ok, ok],
  ['intermediate clientAuth', from(issue(clientMiddle), clientMiddle), [root], no, no],
  ['intermediate any purpose', from(issue(anyMiddle), anyMiddle), [root], no, no],
  ['root clientAuth', from(issue(clientRoot)), [clientRoot], no, no],
  ['root any purpose', from(issue(anyRoot)), [anyRoot], no, no],
  ['root serverAuth', from(issue(serverRoot)), [serverRoot], ok, ok],
  ['leaf RSA-1024', from(issue(root, { bits: 1024 })), [root], no, no],
  ['intermediate RSA-1024', from(issue(weakMiddle), weakMiddle), [root], no, no],
  ['root RSA-1024', from(issue(weakRoot)), [weakRoot], no, no],
  ['leaf SHA-1', from(issue(root, { hash: 'sha1' })), [root], no, no],
  ['intermediate SHA-1', from(issue(sha1Middle), sha1Middle), [root], no, no],
  ['root SHA-1', from(issue(sha1Root)), [sha1Root], ok, ok],
  ['wildcard name', from(named('DNS:*.invalid')), [root], no, no],
  ['common name only', from(noNames('/CN=fixture.invalid')), [root], ok, ok],
  ['two common names', from(noNames('/CN=fixture.invalid/CN=second.invalid')), [root], ok, ok],
  ['common name beside another DNS name', from(issue(root, { subject: '/CN=fixture.invalid',
    extensions: withNames('DNS:wrong.invalid') })), [root], no, no],
  ['common name beside an IP name', from(issue(root, { subject: '/CN=fixture.invalid',
    extensions: withNames('IP:127.0.0.1') })), [root], ok, ok],
];

async function attempt(p, transport) {
  const before = [p.requests.length, p.flights.length];
  let accepted = true, error;
  try { assert.equal((await transport.get('/')).status, 200); }
  catch (e) { accepted = false; error = e; }
  for (let i = 0; i < 20 && p.flights.length === before[1]; i++) await delay(5);
  await delay(5);
  const flight = Buffer.concat(p.flights.slice(before[1]));
  return { accepted, error, http: p.requests.length > before[0],
    // The certificate is readable in TLS 1.2. An encrypted one cannot fit beside an alert.
    identity: flight.includes(new X509Certificate(client.cert).raw) || flight.length > 200 };
}
for (const version of ['TLSv1.2', 'TLSv1.3']) {
  for (const [label, identity, roots, ordinaryResult, ieeeResult] of chainCases) {
    test(version + ' server check: ' + label, async t => {
      const p = await peer(t, { identity, version, wire: true, suites: gcm + ':' + rsa });
      const options = { tls: material(client, roots.map(x => x.single)) };
      const node = await attempt(p, p.transport(false, options, baseline));
      const plain = await attempt(p, p.transport(false, options));
      const ieee = await attempt(p, p.transport(true, options));
      const line = x => (x.accepted ? 'accept' : 'refuse') + ' ' + (x.identity ? 'cert' : '-') + ' ' + (x.http ? 'http' : '-');
      console.log('TABLE', [version, label, line(node), line(plain), line(ieee)].join(' | '));
      assert.equal(node.accepted, ordinaryResult, 'Node reference');
      for (const [result, expected] of [[plain, ordinaryResult], [ieee, ieeeResult]]) {
        assert.deepEqual([result.accepted, result.http, result.identity], [expected, expected, expected]);
        if (!expected) assert(result.error instanceof CsipTlsError, String(result.error));
      }
    });
  }
}
