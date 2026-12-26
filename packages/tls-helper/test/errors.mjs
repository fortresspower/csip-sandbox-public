import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startCsipHelper, csipHelperStatus, stopCsipHelper, CsipTlsError, CsipWriteUnknownError } from '/tmp/package/dist/tls-helper/index.js';
import { issue, listen, material, other, peer, root, server } from './fixtures.mjs';

// What an error tells: the alert of a refused client certificate, and if the request may have been sent.
await startCsipHelper();
after(stopCsipHelper);
const failed = promise => promise.then(() => assert.fail('no error'), error => error);

// Node closes without an alert, so OpenSSL plays a server that sends one.
async function strict(t, options) {
  const free = createServer(), port = await listen(free);
  free.close();
  writeFileSync('s.key', server.key, { mode: 0o600 });
  writeFileSync('s.crt', server.cert);
  const child = spawn('openssl', ['s_server', '-accept', String(port), '-key', 's.key', '-cert', 's.crt', '-CAfile', root.id + '.crt',
    '-Verify', '3', '-verify_return_error', '-www', '-quiet', ...options], { stdio: 'ignore' });
  t.after(() => child.kill());
  while (!await new Promise(resolve => connect(port, '127.0.0.1').on('connect', function () { this.destroy(); resolve(true); })
    .on('error', () => resolve(false)))) await delay(20);
  return 'https://fixture.invalid:' + port;
}

const use = usage => issue(root, { extensions: 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=' + usage });
for (const version of ['1_2', '1_3']) test('the alert of a refused client certificate, TLS ' + version, async t => {
  const base = await peer(t);
  const revoked = issue(root);
  writeFileSync('index', 'R\t400101000000Z\t250101000000Z\t' + Number(revoked.id).toString(16).padStart(2, '0').toUpperCase() + '\tunknown\t/CN=x\n');
  writeFileSync('ca.cnf', '[ca]\ndefault_ca=d\n[d]\ndatabase=index\ndefault_md=sha256\ndefault_crl_days=2\n');
  execFileSync('openssl', ['ca', '-config', 'ca.cnf', '-gencrl', '-keyfile', root.id + '.key', '-cert', root.id + '.crt', '-out', 'crl.pem'], { stdio: 'ignore' });
  for (const [label, identity, alert, options] of [['unknown CA', issue(other), 48, []], ['wrong use', use('serverAuth'), 43, []],
    ['revoked', revoked, 44, ['-crl_check', '-CRL', 'crl.pem']], ['accepted', use('clientAuth'), undefined, []]]) {
    const baseUrl = await strict(t, ['-tls' + version, ...options]);
    const x = base.transport(false, { baseUrl, tls: material(identity), serverTrust: { kind: 'connection-ca', origin: baseUrl },
      circuitBreaker: { failureThreshold: 1000 } });
    if (!alert) { assert.equal((await x.get('/')).status, 200); continue; }
    for (let i = 0; i < 20; i++) {
      const read = await failed(x.get('/'));
      assert(read instanceof CsipTlsError, label + ' ' + read);
      assert.equal(read.alert, alert, label);
      assert.equal(read.sent, version === '1_3', 'TLS 1.3 refuses only after the request may have left');
      const write = await failed(x.post('/', 'body'));
      if (version === '1_3') assert(write instanceof CsipWriteUnknownError && write.sent);
      else assert.equal(write.sent, false);
      const refusal = version === '1_3' ? write.cause : write;
      assert(refusal instanceof CsipTlsError, label);
      assert.equal(refusal.alert, alert, label);
    }
  }
});

test('other failures name no alert', async t => {
  const p = await peer(t, { suites: 'ECDHE-RSA-AES128-GCM-SHA256' });
  const refused = await failed(p.transport().get('/'));
  assert(refused instanceof CsipTlsError);
  assert.deepEqual([refused.alert, refused.sent], [undefined, false]);
  const q = await peer(t);
  const foreign = await failed(q.transport(false, { tls: material(undefined, [other.cert]) }).get('/'));
  assert.deepEqual([foreign.verify > 0, foreign.alert, foreign.sent], [true, undefined, false]);
});

test('each error says if the request may have been sent', async t => {
  const p = await peer(t, { response(req, res) {
    const [, what] = req.url.split('/');
    if (what === 'cut') return res.destroy();
    if (what === 'hold') return;
    if (what === 'large') return res.end('x'.repeat(2000));
    if (what === 'away') return res.writeHead(302, { location: 'https://other.invalid/' }).end();
    if (what === 'broken') return req.socket.end('HTTP/1.1 200 OK\r\na : b\r\nContent-Length: 2\r\n\r\nok');
    res.writeHead(+what || 200).end();
  } });
  const options = { circuitBreaker: { failureThreshold: 1000 }, maxResponseBytes: 1000 };
  const x = p.transport(false, options), fast = p.transport(false, { ...options, timeoutMs: 100 });
  for (const method of ['GET', 'POST']) {
    for (const [path, y = x] of [['/404'], ['/401'], ['/503'], ['/cut'], ['/large'], ['/away'], ['/broken'], ['/hold', fast]]) {
      assert.equal((await failed(y.request(method, path))).sent, true, method + ' ' + path);
    }
  }
  const elsewhere = p.transport(false, { ...options, resolveDns: async () => ['127.0.0.9'] });
  const lookup = p.transport(false, { ...options, resolveDns: async () => { throw new Error('no name'); } });
  const open = p.transport(false, { circuitBreaker: { failureThreshold: 1 }, resolveDns: async () => { throw new Error('no name'); } });
  await failed(open.get('/'));
  for (const [label, request] of Object.entries({ 'no listener': () => elsewhere.post('/', 'body'), lookup: () => lookup.get('/'),
    breaker: () => open.get('/'), 'other origin': () => x.get('https://other.invalid/'), header: () => x.request('GET', '/', { headers: { host: 'a' } }),
    body: () => x.post('/', 'x'.repeat(9 << 20)), method: () => x.request('PATCH', '/') })) {
    assert.equal((await failed(request())).sent, false, label);
  }
  // Waiting and active requests at the end of the helper, each with its own answer
  const active = Array.from({ length: 24 }, (_, i) => failed(x.request(i % 2 ? 'GET' : 'PUT', '/hold')));
  const n = p.requests.length;
  while (p.requests.length < n + 24) await delay(1);
  const waiting = ['GET', 'POST'].map(method => failed(x.request(method, '/hold')));
  await delay(20);
  process.kill(csipHelperStatus().pid, 'SIGKILL');
  assert((await Promise.all(active)).every(error => error.sent === true));
  assert((await Promise.all(waiting)).every(error => error.sent === false && error.code === 'CSIP_NATIVE_UNAVAILABLE'));
  await delay(150);
  // The reason of a cancel belongs to the caller and stays as it is.
  const own = new AbortController(), reason = Object.assign(new Error('own'), { shared: true });
  const cancelled = failed(x.request('GET', '/hold', { signal: own.signal }));
  await delay(50);
  own.abort(reason);
  assert.equal(await cancelled, reason);
  assert(!('sent' in reason));
});
