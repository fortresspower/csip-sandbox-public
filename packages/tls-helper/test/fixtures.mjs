import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { createServer as tcp, connect } from 'node:net';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createCsipTransport } from '/tmp/package/dist/tls-helper/index.js';

export const v4 = '127.0.0.1';
export const gcm = 'ECDHE-ECDSA-AES128-GCM-SHA256';
export const ccm = 'ECDHE-ECDSA-AES128-CCM8';
export const rsa = 'ECDHE-RSA-AES128-GCM-SHA256';

const openssl = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'ignore'] });
const ca = 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign';
const leaf = 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n' +
  'subjectAltName=DNS:fixture.invalid,IP:127.0.0.1,IP:::1';
let serial = 0;
const utc = time => new Date(time).toISOString().replace(/\.\d+|\D/g, m => m === 'Z' ? m : '');

// Only issuers need a key file in the fixture tmpfs. Client keys stay in pipes.
// Passing an earlier authority as same reuses its name and key, like a cross-signed root.
export function issue(issuer, { extensions = leaf, bits, hash = 'sha256', expired = false, seconds, same, subject } = {}) {
  const id = String(++serial);
  const name = subject ?? same?.name ?? '/CN=fixture-' + id;
  const key = openssl('req', '-new', ...(same ? ['-key', same.id + '.key'] : ['-newkey',
    ...(bits ? ['rsa:' + bits] : ['ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1']), '-nodes', '-keyout', '-']),
    '-subj', name, '-out', 'req');
  if (!issuer || extensions.includes('CA:TRUE')) writeFileSync(id + '.key', same?.key ?? key, { mode: 0o600 });
  writeFileSync('ext', extensions + '\n');
  openssl('x509', '-req', '-' + hash, '-in', 'req', '-extfile', 'ext', '-set_serial', id,
    ...(expired ? ['-not_before', '20200101000000Z', '-not_after', '20210101000000Z']
      : seconds ? ['-not_before', '20200101000000Z', '-not_after', utc(Date.now() + seconds * 1000)] : ['-days', '2']),
    ...(issuer ? ['-CA', issuer.id + '.crt', '-CAkey', issuer.id + '.key'] : ['-signkey', id + '.key']),
    '-out', id + '.crt');
  const cert = readFileSync(id + '.crt');
  return { id, name, single: cert, key: same?.key ?? key, cert: issuer?.parent ? Buffer.concat([cert, issuer.cert]) : cert, parent: issuer };
}

export const root = issue(null, { extensions: ca });
export const other = issue(null, { extensions: ca });
export const client = issue(root);
export const server = issue(root);
export const authority = (extra = '', issuer = root, options = {}) =>
  issue(issuer, { ...options, extensions: ca + '\n' + extra });
export const withNames = names => leaf.replace(/DNS:fixture.*/, names);
export const material = (identity = client, roots = [root.cert]) => ({
  certificate: identity.cert, privateKey: identity.key, certificateAuthorities: roots,
});

export async function listen(server, ip = v4) {
  server.listen(0, ip);
  await once(server, 'listening');
  return server.address().port;
}

function hello(socket, record, rest) {
  let bytes = Buffer.alloc(0);
  function data(chunk) {
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length < 5 || bytes.length < 5 + bytes.readUInt16BE(3)) return;
    socket.off('data', data);
    rest(bytes.subarray(5 + bytes.readUInt16BE(3)));
    socket.on('data', rest);
    const offset = 44 + bytes[43];
    const ids = bytes.subarray(offset + 2, offset + 2 + bytes.readUInt16BE(offset));
    let pos = offset + 2 + ids.length;
    pos += 1 + bytes[pos]; // Legacy compression methods
    const end = pos + 2 + bytes.readUInt16BE(pos);
    let versions;
    const lists = {};
    for (pos += 2; pos < end;) {
      const type = bytes.readUInt16BE(pos);
      const length = bytes.readUInt16BE(pos + 2);
      pos += 4;
      if (type === 43) versions = bytes.subarray(pos + 1, pos + length).toString('hex').match(/..../g);
      const name = { 10: 'groups', 13: 'signatures', 50: 'certificateSignatures' }[type];
      if (name) lists[name] = bytes.subarray(pos + 2, pos + length).toString('hex').match(/..../g);
      pos += length;
    }
    record(ids.toString('hex').match(/..../g), versions, lists);
  }
  socket.on('data', data);
}

export async function peer(t, { identity = server, ip = v4, suites = gcm, version = 'TLSv1.2',
  response = (_, res) => res.end('ok'), wire = false, sigalgs } = {}) {
  const requests = [], sessions = [], offers = [], versions = [], errors = [], flights = [], lists = [];
  // Only the test server enables obsolete suites for negative controls.
  const service = createServer({ key: identity.key, cert: identity.cert, ca: root.cert,
    // The list would also limit the client's signature, which is not the subject there.
    requestCert: !sigalgs, rejectUnauthorized: !sigalgs, honorCipherOrder: true, sigalgs,
    ciphers: suites + ':@SECLEVEL=0', minVersion: version, maxVersion: version }, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    response(req, res);
  });
  service.on('tlsClientError', e => errors.push(e.code));
  service.on('secureConnection', socket => sessions.push({
    version: socket.getProtocol(), suite: socket.getCipher().standardName,
    fingerprint: socket.getPeerCertificate().fingerprint256, authorized: socket.authorized,
  }));
  const port = await listen(service, ip);
  t.after(() => service.close());
  const tap = tcp(a => {
    const b = connect(port, ip);
    a.on('error', () => b.destroy());
    b.on('error', () => a.destroy());
    const flight = flights.push(Buffer.alloc(0)) - 1;
    hello(a, (ids, supported, more) => { offers.push(ids); versions.push(supported); lists.push(more); },
      bytes => { flights[flight] = Buffer.concat([flights[flight], bytes]); });
    a.pipe(b).pipe(a);
  });
  const target = wire ? await listen(tap, ip) : port;
  if (wire) t.after(() => tap.close());
  const origin = 'https://fixture.invalid:' + target;
  function transport(ieee = false, options = {}, factory = createCsipTransport) {
    const x = factory({ baseUrl: origin, environment: 'local-test', timeoutMs: 3000,
      tls: material(), resolveDns: async () => [ip],
      serverTrust: { kind: 'connection-ca', origin, ...(ieee && { ieee2030_5: true }) }, ...options });
    t.after(() => x.close());
    return x;
  }
  return { service, origin, transport, requests, offers, versions, sessions, errors, flights, lists };
}
