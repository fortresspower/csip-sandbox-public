import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, readSync, readdirSync, readlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { startCsipHelper, csipHelperStatus, stopCsipHelper,
  CsipNativeUnavailableError, CsipWriteUnknownError } from '/tmp/package/dist/tls-helper/index.js';
import { Reader, READY, words } from '/tmp/package/dist/tls-helper/protocol.js';
import { supervisor } from '/tmp/package/dist/tls-helper/supervisor.js';
import { createCsipTransport as baseline } from '/tmp/package/dist/transport.js';
import { ResourceClient } from '/tmp/package/dist/resource-client.js';
import { MemorySessionStore } from '/tmp/package/dist/session-store.js';
import { authority, client, issue, listen, material, other, peer, root, v4 } from './fixtures.mjs';

after(stopCsipHelper);
const pid = () => csipHelperStatus().pid;
const helper = '/opt/csip/csip-helper';

test('one ready helper, partial and coalesced frames, excessive and truncated input', async () => {
  const ids = await Promise.all(Array.from({ length: 8 }, async () => { await startCsipHelper(); return pid(); }));
  assert.equal(new Set(ids).size, 1);
  assert.equal(csipHelperStatus().state, 'ready');
  assert(READY.endsWith(' OpenSSL/' + process.versions.openssl), 'the helper checks paths with the OpenSSL release of Node');
  const read = new Reader(), frames = [];
  const bytes = Buffer.concat([words(3), Buffer.from('abc'), words(1), Buffer.from('d')]);
  for (const part of [bytes.subarray(0, 2), bytes.subarray(2, 5), bytes.subarray(5)]) {
    read.push(part, frame => frames.push(String(frame)));
  }
  assert.deepEqual(frames, ['abc', 'd']);
  assert.throws(() => read.push(words(0xffffffff), () => {}));
  for (const input of [words(0xffffffff), words(12, 3), words(2), words(8, 1, 99)]) {
    assert.equal(spawnSync(helper, { input, env: {} }).status, 2);
  }
  assert.equal(spawnSync(helper, { input: words(4, 123), env: {} }).status, 0);
  // Its 640 files: it raises a low soft limit and does not start with a low hard one.
  const limited = option => spawnSync('sh', ['-c', 'ulimit ' + option + ' 300; exec ' + helper], { input: '' }).status;
  assert.deepEqual([limited('-S -n'), limited('-n')], [0, 2]);
});

test('bad trust, missing credentials, mismatched key and expired client fail before HTTP', async t => {
  const p = await peer(t);
  for (const options of [
    { tls: undefined }, { tls: material(client, []) }, { tls: { ...material(), privateKey: other.key } },
    { serverTrust: { kind: 'connection-ca', origin: 'https://other.invalid' } },
    { serverTrust: { kind: 'public-pki', origin: p.origin } },
    { environment: 'deployed', serverTrust: undefined },
    { environment: 'deployed', baseUrl: 'https://[::1]', serverTrust: undefined, tls: { certificate: client.cert, privateKey: client.key } },
  ]) assert.throws(() => p.transport(false, options), { name: 'CsipConfigurationError' });
  await assert.rejects(p.transport(false, { tls: material(issue(root, { expired: true })) }).get('/'),
    { name: 'CsipAuthenticationError' });
  assert.equal(p.sessions.length, 0);
  assert.equal((await p.transport().get('/')).status, 200);
});

test('wrong host and unknown signer, host roots isolated from effective public roots', async t => {
  const p = await peer(t);
  const wrong = p.origin.replace('fixture', 'wrong');
  const publicTrust = { tls: { certificate: client.cert, privateKey: client.key }, serverTrust: undefined };
  const defaults = getCACertificates('default');
  console.log('default roots', defaults.length, 'bytes', Buffer.byteLength(defaults.join('\n')));
  assert(defaults.length > 50);
  await assert.rejects(p.transport(false, { baseUrl: wrong, serverTrust: undefined }).get('/'), { curlCode: 60 });
  await assert.rejects(p.transport(false, publicTrust).get('/'), { curlCode: 60 });
  assert.equal(p.requests.length, 0);
  setDefaultCACertificates([...defaults, root.cert.toString()]);
  try {
    await assert.rejects(p.transport(false, { tls: material(client, [other.cert]) }).get('/'), { curlCode: 60 });
    assert.equal((await p.transport(false, publicTrust).get('/public')).status, 200);
  } finally { setDefaultCACertificates(defaults); }
  assert.equal((await p.transport().get('/private')).status, 200);
  assert.deepEqual(p.requests, ['GET /public', 'GET /private']);
});

for (const ip of [v4, '::1']) test('pin ' + ip + ', refuse a different address and mixed results', async t => {
  const p = await peer(t, { ip });
  const dead = ip === v4 ? '127.0.0.2' : v4;
  const x = p.transport(false, { resolveDns: async () => [ip, dead] });
  assert.equal((await x.get('/')).body, 'ok');
  await assert.rejects(p.transport(false, { resolveDns: async () => [dead, ip] }).get('/'),
    { name: 'CsipRetryableServerError' });
  for (const answers of [[], [ip, '10.1.1.1'], ['invalid'], [ip, '2001:db8::1']]) {
    await assert.rejects(p.transport(false, { resolveDns: async () => answers }).get('/'), { name: 'CsipProtocolError' });
  }
  assert.equal(p.requests.length, 1);
});

test('approved port and path, private and mapped answers, origin and header guards', async t => {
  const p = await peer(t);
  let pin = v4;
  const x = p.transport(false, { environment: 'deployed', baseUrl: p.origin + '/base', resolveDns: async () => [pin] });
  for (pin of [v4, '::1', '10.0.0.1', '169.254.169.254', '::ffff:7f00:1', '::ffff:10.1.1.1', 'fc00::1']) {
    await assert.rejects(x.get('/'), { name: 'CsipProtocolError' });
  }
  const local = p.transport(false, { baseUrl: p.origin + '/base/path' });
  for (const href of ['https://other.invalid/', 'https://x@' + p.origin.slice(8), 'http://[']) {
    await assert.rejects(local.get(href), { name: 'CsipProtocolError' });
  }
  for (const headers of [{ Host: 'bad' }, { 'content-length': '4' }, { 'Transfer-Encoding': 'chunked' }, { x: 'a\r\nb' }]) {
    await assert.rejects(local.request('GET', '/', { headers }), { name: 'CsipProtocolError' });
  }
  await local.get('next?q=1#fragment');
  assert.deepEqual(p.requests, ['GET /base/next?q=1']);
});

for (const status of [301, 302]) test(status + ' redirects, method, origin, loop and hop limits', async t => {
  let checks = 0;
  const p = await peer(t, { response(req, res) {
    const path = req.url;
    if (path === '/0') return res.end('ok');
    const location = { '/loop': '/loop#again', '/cross': 'https://other.invalid/', '/relative/from': '../0' }[path]
      ?? '/' + (Number(path.slice(1)) - 1);
    res.writeHead(status, { location }).end();
  } });
  const x = p.transport(false, { resolveDns: async () => { checks++; return [v4]; } });
  await x.get('/3');
  assert.equal(checks, 4);
  await x.exchange('GET', '/relative/from');
  assert.equal(checks, 6);
  await assert.rejects(x.request('GET', '/1', { noRedirect: true }), { name: 'CsipProtocolError', status });
  assert.equal(checks, 7);
  for (const [path, count] of [['/cross', 1], ['/loop', 1], ['/4', 4]]) {
    const n = checks;
    await assert.rejects(x.get(path), { name: 'CsipProtocolError' });
    assert.equal(checks, n + count);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const n = p.requests.length;
    await assert.rejects(x.request(method, '/1', { body: 'body' }), { name: 'CsipProtocolError', status });
    assert.deepEqual(p.requests.slice(n), [method + ' /1']);
  }
  let calls = 0;
  const y = p.transport(false, { resolveDns: async () => [++calls === 1 ? v4 : '10.0.0.1'] });
  await assert.rejects(y.get('/1'), { name: 'CsipProtocolError' });
  assert.equal(calls, 2);
  assert.equal(p.requests.at(-1), 'GET /1');
});

test('exact and excessive streamed response, truncated body, headers and HTTP errors', async t => {
  const p = await peer(t, { response(req, res) {
    if (req.url === '/cut') {
      res.writeHead(200, { 'content-length': '10' });
      res.write('a');
      return setImmediate(() => res.destroy());
    }
    if (req.url === '/headers') return res.writeHead(200, { x: 'x'.repeat(66000) }).end();
    if (req.url === '/exact' || req.url === '/large') {
      res.write('x'.repeat(1024));
      return res.end(req.url === '/large' ? 'y' : '');
    }
    res.writeHead(+req.url.slice(1), { 'content-type': 'text/plain' }).end('cause');
  } });
  const x = p.transport(false, { maxResponseBytes: 1024 });
  assert.equal((await x.get('/exact')).body.length, 1024);
  await assert.rejects(x.get('/large'), { name: 'CsipResponseTooLargeError' });
  await assert.rejects(x.get('/headers'), { name: 'CsipProtocolError' });
  await assert.rejects(x.get('/cut'), { name: 'CsipRetryableServerError' });
  for (const [status, name] of [[401, 'CsipAuthorizationError'], [403, 'CsipAuthorizationError'],
    [404, 'CsipProtocolError'], [408, 'CsipTimeoutError'], [429, 'CsipRetryableServerError'],
    [503, 'CsipRetryableServerError']]) {
    await assert.rejects(x.get('/' + status), { status, name, responseBody: 'cause', responseContentType: 'text/plain' });
    assert.equal((await x.exchange('GET', '/' + status)).status, status);
  }
  assert.equal((await x.get('/304')).status, 304);
});

test('cancellation during lookup, TLS connect and body, deadlines and recovery', async t => {
  const stalled = createServer(socket => socket.resume());
  const port = await listen(stalled);
  t.after(() => stalled.close());
  const p = await peer(t, { response(req, res) {
    if (req.url === '/stall') res.write('part');
    else res.end('ok');
  } });
  const original = pid();
  for (const phase of ['lookup', 'connect', 'body']) {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const x = p.transport(false, phase === 'lookup' ? {
      resolveDns: async () => { started.resolve(); return new Promise(() => {}); },
    } : phase === 'connect' ? { baseUrl: 'https://fixture.invalid:' + port, serverTrust: undefined } : {});
    if (phase === 'connect') stalled.once('connection', socket => {
      socket.once('close', disconnected.resolve);
      socket.once('data', () => started.resolve());
    });
    if (phase === 'body') p.service.once('request', req => {
      req.socket.once('close', disconnected.resolve);
      setTimeout(started.resolve, 15);
    });
    const result = x.request('GET', '/stall', { signal: controller.signal });
    await started.promise;
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    if (phase !== 'lookup') await Promise.race([disconnected.promise,
      delay(500, undefined, { ref: false }).then(() => { throw new Error('Socket still open'); })]);
    assert.equal((await p.transport().get('/healthy')).status, 200);
  }
  await assert.rejects(p.transport(false, { timeoutMs: 100 }).get('/stall'), { name: 'CsipTimeoutError' });
  await assert.rejects(p.transport(false, { timeoutMs: 100, resolveDns: () => new Promise(() => {}) }).get('/'),
    { name: 'CsipTimeoutError' });
  assert.equal(pid(), original);
});

test('no replay after a connection cut, successful UTF-8 writes and queue pressure', async t => {
  const received = [];
  const p = await peer(t, { async response(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([req.headers['content-type'], req.headers['content-length'], Buffer.concat(chunks).length]);
    if (req.url === '/cut') res.destroy();
    else res.end('ok');
  } });
  const x = p.transport();
  await assert.rejects(x.post('/cut', 'hello'), CsipWriteUnknownError);
  await assert.rejects(x.put('/cut', 'hello'), CsipWriteUnknownError);
  assert.deepEqual(p.requests, ['POST /cut', 'PUT /cut']);
  const body = 'é'.repeat(200000);
  await Promise.all(Array.from({ length: 12 }, (_, i) => x.put('/' + i, body)));
  assert.equal(received.length, 14);
  for (const record of received.slice(2)) assert.deepEqual(record, ['application/sep+xml', '400000', 400000]);
  await assert.rejects(x.post('/', 'x'.repeat(8 << 20)), { name: 'CsipConfigurationError' });
});

test('crash after POST reaches peer, explicit recovery without replay', async t => {
  const p = await peer(t, { response(req, res) { if (req.method === 'GET') res.end('ok'); } });
  const x = p.transport();
  const original = pid();
  const started = once(p.service, 'request');
  const result = x.post('/once', 'write');
  await started;
  process.kill(original, 'SIGKILL');
  await assert.rejects(result, { code: 'CSIP_WRITE_UNKNOWN', retryable: false });
  assert.equal(csipHelperStatus().state, 'unavailable');
  await assert.rejects(x.get('/'), CsipNativeUnavailableError);
  await delay(150);
  assert.equal((await x.get('/healthy')).status, 200);
  assert.notEqual(pid(), original);
  assert.deepEqual(p.requests, ['POST /once', 'GET /healthy']);
});

for (const method of ['DELETE', 'POST', 'GET']) test('300 times ' + method + ', 24 concurrent, stable descriptors', async t => {
  let active = 0, peak = 0;
  // The first answers wait for 24 open requests, whatever the speed of the computer.
  const full = Promise.withResolvers();
  const p = await peer(t, { response(req, res) {
    peak = Math.max(peak, ++active);
    if (active === 24) full.resolve();
    res.once('finish', () => --active);
    full.promise.then(() => setTimeout(() => res.end('<DeviceCapability/>'), 10));
  } });
  const x = p.transport();
  const original = pid();
  const snapshot = () => ({
    rssKiB: +readFileSync('/proc/' + original + '/status', 'utf8').match(/VmRSS:\s+(\d+)/)[1],
    files: readdirSync('/proc/' + original + '/fd').length,
    nodeRssKiB: process.memoryUsage().rss / 1024,
    nodeFiles: readdirSync('/proc/self/fd').length,
  });
  const start = snapshot();
  const when = performance.now();
  await Promise.all(Array.from({ length: 26 }, async (_, lane) => {
    for (let i = lane; i < 300; i += 26) assert.equal((await x.request(method, '/' + i)).body, '<DeviceCapability/>');
  }));
  const ms = Math.round(performance.now() - when);
  x.close();
  await delay(50);
  const end = snapshot();
  console.log('soak', method, JSON.stringify({ start, end, ms, peak, sessions: p.sessions.length }));
  // Each DELETE has its own connection. The others keep one for each of their places.
  assert.equal(p.sessions.length, method === 'DELETE' ? 300 : 24);
  assert.equal(new Set(p.requests).size, 300);
  assert.equal(peak, 24);
  assert.equal(pid(), original);
  assert.equal(end.files, start.files);
  assert(end.rssKiB - start.rssKiB < 16384);
});

test('search actual key in process metadata, writable files, response stream and diagnostics', async t => {
  const { syncBuiltinESMExports } = await import('node:module');
  const children = process.getBuiltinModule('child_process');
  const spawn = children.spawn;
  const log = [];
  stopCsipHelper();
  // Capture even the diagnostics that the supervisor normally discards.
  children.spawn = (file, args, options) => {
    const child = spawn(file, args, { ...options, stdio: 'pipe' });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => log.push(chunk));
    return child;
  };
  syncBuiltinESMExports();
  try { await startCsipHelper(); }
  finally { children.spawn = spawn; syncBuiltinESMExports(); }
  const key = client.key;
  const contains = bytes => bytes.includes(key) || bytes.includes(key.toString().split('\n')[1]);
  assert(contains(Buffer.concat([Buffer.from('control'), key])));
  const p = await peer(t, { response(req, res) { res.write('part'); } });
  const started = once(p.service, 'request');
  const x = p.transport();
  const request = x.get('/part');
  const [, response] = await started;
  const proc = '/proc/' + pid();
  for (const name of ['cmdline', 'environ']) assert(!contains(readFileSync(proc + '/' + name)));
  const fds = readdirSync(proc + '/fd').map(id => readlinkSync(proc + '/fd/' + id));
  assert.equal(fds.filter(name => name.startsWith('/memfd:csip')).length, 2);
  let files = 0;
  function scan(dir) {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const path = dir + '/' + f.name;
      if (f.isDirectory()) scan(path);
      if (f.isFile()) { files++; assert(!contains(readFileSync(path))); }
    }
  }
  scan('/tmp');
  scan('/dev/shm');
  response.end();
  await request;
  assert(log.length);
  assert(!contains(Buffer.concat(log)));
  console.log('key scan', files, 'regular files, 2 anonymous memfds,', log.length, 'output chunks');
});

test('the PEM text of the key leaves the memory of the helper after use', async t => {
  const p = await peer(t);
  const user = issue(root, { bits: 2048 });
  const x = p.transport(false, { tls: material(user) });
  await x.get('/');
  x.close();
  await delay(50);
  const count = pem => {
    const text = String(pem).split('\n').slice(1, 3).join('\n');
    const fd = openSync('/proc/' + pid() + '/mem', 'r');
    let hits = 0;
    for (const line of readFileSync('/proc/' + pid() + '/maps', 'utf8').split('\n')) {
      const range = /^(\w+)-(\w+) rw/.exec(line);
      if (!range) continue;
      const start = parseInt(range[1], 16);
      const bytes = Buffer.alloc(parseInt(range[2], 16) - start);
      try { readSync(fd, bytes, 0, bytes.length, start); } catch { continue; }
      if (bytes.includes(text)) hits++;
    }
    closeSync(fd);
    return hits;
  };
  assert(count(root.cert), 'the kept trust bundle must be found');
  assert.equal(count(user.key), 0);
});

test('client renewal rebinds a new identity without restarting the helper', async t => {
  const original = pid();
  const p = await peer(t);
  const a = p.transport();
  await a.get('/');
  a.close();
  await assert.rejects(a.get('/'), { name: 'AbortError' });
  await p.transport(false, { tls: material(issue(root)) }).get('/');
  assert.notEqual(p.sessions[0].fingerprint, p.sessions[1].fingerprint);
  assert.equal(pid(), original);
});

test('client identity follows the defaults of the Node secure context', async t => {
  const p = await peer(t);
  const weak = authority('', root, { bits: 1024 }), sha1 = authority('', root, { hash: 'sha1' });
  for (const [label, identity, accepted] of [
    ['RSA-1024', issue(root, { bits: 1024 }), false], ['RSA-1536', issue(root, { bits: 1536 }), false],
    ['RSA-2048', issue(root, { bits: 2048 }), true], ['SHA-1 signature on the leaf', issue(root, { hash: 'sha1' }), true],
    ['weak intermediate', issue(weak), false], ['SHA-1 intermediate', issue(sha1), true],
    ['ordinary intermediate', issue(authority()), true],
  ]) {
    const options = { tls: material(identity) };
    const node = await p.transport(false, options, baseline).get('/').then(() => true, () => false);
    assert.equal(node, accepted, 'Node ' + label);
    for (const ieee of [false, true]) {
      const n = p.sessions.length;
      if (accepted) assert.equal((await p.transport(ieee, options).get('/')).status, 200, label);
      else assert.throws(() => p.transport(ieee, options), { name: 'CsipConfigurationError' }, label);
      assert.equal(p.sessions.length, n + +accepted, label);
    }
  }
});

test('only an own true value selects the IEEE policy', async t => {
  const p = await peer(t);
  const policy = (base, own) => ({ serverTrust: Object.assign(Object.create(base),
    { kind: 'connection-ca', origin: p.origin }, own) });
  for (const [base, own, expected] of [[{ ieee2030_5: true }, {}, false], [{ ieee2030_5: 'yes' }, {}, false],
    [{ ieee2030_5: true }, { ieee2030_5: false }, false], [{ ieee2030_5: true }, { ieee2030_5: undefined }, false],
    [null, { ieee2030_5: true }, true]]) {
    assert.equal(p.transport(false, policy(base, own)).ieee2030_5, expected);
  }
  for (const value of ['true', 1, null, {}]) {
    assert.throws(() => p.transport(false, policy({}, { ieee2030_5: value })), { name: 'CsipConfigurationError' });
  }
});

test('refused options copy no key and a failed construction wipes the copy', async t => {
  const p = await peer(t);
  const from = Buffer.from;
  const copies = [];
  Buffer.from = function (value, ...rest) {
    const copy = from.call(Buffer, value, ...rest);
    if (value === client.key || value === other.key) copies.push(copy);
    return copy;
  };
  try {
    for (const options of [{ timeoutMs: 0 }, { maxResponseBytes: -1 }, { circuitBreaker: { failureThreshold: 0 } },
      { circuitBreaker: { resetTimeoutMs: 0 } }, { timeoutMs: 0x7fffffff }]) {
      assert.throws(() => p.transport(false, options), { name: 'CsipConfigurationError' });
    }
    assert.equal(copies.length, 0);
    assert.throws(() => p.transport(false, { tls: { ...material(), privateKey: other.key } }), { name: 'CsipConfigurationError' });
    assert.throws(() => p.transport(false, { tls: { ...material(), certificate: from('none') } }), { name: 'CsipConfigurationError' });
    p.transport().close();
    assert.equal(copies.length, 3);
    for (const copy of copies) assert(copy.every(byte => byte === 0));
  } finally { Buffer.from = from; }
});

test('any cancel reason settles a waiting and an active request', async t => {
  const p = await peer(t, { response(req, res) { if (req.url === '/open') res.end('ok'); } });
  const x = p.transport();
  const blocker = new AbortController();
  const busy = Array.from({ length: 24 }, () => x.request('GET', '/busy', { signal: blocker.signal }).catch(() => {}));
  while (p.requests.length < 24) await delay(5);
  for (const reason of [null, false, 0, '', undefined, 'text', new Error('own')]) {
    for (const method of ['GET', 'POST']) {
      const controller = new AbortController();
      const result = x.request(method, '/waiting', { signal: controller.signal })
        .then(() => 'answer', error => ({ error }));
      await delay(5);
      controller.abort(reason);
      const settled = await Promise.race([result, delay(500, 'pending')]);
      assert(settled.error !== undefined || reason === undefined || 'error' in settled, 'still pending');
      if (reason === undefined) assert.equal(settled.error.name, 'AbortError');
      else assert.equal(settled.error, reason);
    }
  }
  assert.equal(p.requests.length, 24);
  blocker.abort(null);
  await Promise.all(busy);
  assert.equal((await x.get('/open')).status, 200);
});

const H = 'HTTP/1.1 200 OK\r\n';
const L = 'Content-Length: 2\r\n';
const C = 'Transfer-Encoding: chunked\r\n';
const answers = [
  // Bytes of the server. Node decides unless a stricter result is named.
  ['plain', H + L + '\r\nok'],
  ['status 600', 'HTTP/1.1 600 X\r\n' + L + '\r\nok', 'refuse'],
  ['status 999', 'HTTP/1.1 999 X\r\nContent-Length: 0\r\n\r\n', 'refuse'],
  ['status 599', 'HTTP/1.1 599 X\r\n' + L + '\r\nok'],
  ['status 000', 'HTTP/1.1 000 X\r\n' + L + '\r\nok', 'refuse'],
  ['status 099', 'HTTP/1.1 099 X\r\n' + L + '\r\nok', 'refuse'],
  ['status 199', 'HTTP/1.1 199 X\r\n' + L + '\r\nok', 'refuse'],
  ['two digits', 'HTTP/1.1 20 X\r\n' + L + '\r\nok'],
  ['four digits', 'HTTP/1.1 2000 X\r\n' + L + '\r\nok'],
  ['no reason', 'HTTP/1.1 200\r\n' + L + '\r\nok'],
  ['no reason, space', 'HTTP/1.1 200 \r\n' + L + '\r\nok'],
  ['raw reason', 'HTTP/1.1 200 \xe9\x01\r\n' + L + '\r\nok'],
  ['HTTP/1.0', 'HTTP/1.0 200 OK\r\n' + L + '\r\nok'],
  ['HTTP/1.2', 'HTTP/1.2 200 OK\r\n' + L + '\r\nok'],
  ['HTTP/2', 'HTTP/2 200 OK\r\n' + L + '\r\nok'],
  ['HTTP/3', 'HTTP/3 200 OK\r\n' + L + '\r\nok'],
  ['lower case', 'http/1.1 200 OK\r\n' + L + '\r\nok'],
  ['other protocol', 'RTSP/1.0 200 OK\r\n' + L + '\r\nok'],
  ['no head', 'hello'],
  ['nothing', ''],
  ['leading blank line', '\r\n' + H + L + '\r\nok'],
  ['100 then close', 'HTTP/1.1 100 Continue\r\n\r\n'],
  ['100 then 200', 'HTTP/1.1 100 Continue\r\n\r\n' + H + L + '\r\nok'],
  ['103 with location', 'HTTP/1.1 103 Hints\r\nLocation: /x\r\nETag: a\r\n\r\n' + H + L + '\r\nok'],
  ['101', 'HTTP/1.1 101 X\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n'],
  ['101 then 200', 'HTTP/1.1 101 X\r\n\r\n' + H + L + '\r\nok'],
  ['many 100', 'HTTP/1.1 100 Continue\r\n\r\n'.repeat(4000) + H + L + '\r\nok', 'refuse'],
  ['no colon', H + 'broken\r\n' + L + '\r\nok'],
  ['space before colon', H + 'a : b\r\n' + L + '\r\nok'],
  ['empty name', H + ': b\r\n' + L + '\r\nok'],
  ['bad name', H + 'a(b: c\r\n' + L + '\r\nok'],
  ['NUL in value', H + 'a: b\0c\r\n' + L + '\r\nok'],
  ['control in value', H + 'a: b\x01c\r\n' + L + '\r\nok'],
  ['DEL in value', H + 'a: b\x7fc\r\n' + L + '\r\nok'],
  ['tab in value', H + 'a: b\tc\r\n' + L + '\r\nok'],
  ['high bytes', H + 'a: \xe9\xff\r\n' + L + '\r\nok'],
  ['CR in value', H + 'a: b\rc: d\r\n' + L + '\r\nok'],
  ['LF lines', (H + L + '\r\n').replaceAll('\r', '') + 'ok'],
  ['one LF line', H + 'a: b\n' + L + '\r\nok'],
  ['folded', H + 'a: b\r\n c: d\r\n' + L + '\r\nok'],
  ['folded length', H + 'Content-Length:\r\n 2\r\n\r\nok'],
  ['folded first', H + ' a: b\r\n' + L + '\r\nok'],
  ['own prototype', H + '__proto__: x\r\nconstructor: y\r\n' + L + '\r\nok'],
  ['two locations', H + 'Location: /a\r\nLocation: /b\r\nETag: 1\r\nETag: 2\r\n' + L + '\r\nok'],
  ['two tags', H + 'ETag: 1\r\nETag: 2\r\n' + L + '\r\nok'],
  ['two types', H + 'Content-Type: a\r\ncontent-type: b\r\nX: 1\r\nx: 2\r\n' + L + '\r\nok'],
  ['cookies', H + 'Set-Cookie: a\r\nSet-Cookie: b\r\nCookie: a\r\nCookie: b\r\n' + L + '\r\nok'],
  ['empty value', H + 'a:\r\nb: \t \r\n' + L + '\r\nok'],
  ['large head', H + 'a: ' + 'x'.repeat(20000) + '\r\n' + L + '\r\nok'],
  ['head below limit', H + 'a: ' + 'x'.repeat(15000) + '\r\n' + L + '\r\nok'],
  ['3000 headers', H + 'a: b\r\n'.repeat(3000) + L + '\r\nok'],
  ['same length twice', H + L + L + '\r\nok'],
  ['two lengths', H + L + 'Content-Length: 3\r\n\r\nok'],
  ['length list', H + 'Content-Length: 2, 2\r\n\r\nok'],
  ['signed length', H + 'Content-Length: +2\r\n\r\nok'],
  ['negative length', H + 'Content-Length: -2\r\n\r\nok'],
  ['hex length', H + 'Content-Length: 0x2\r\n\r\nok'],
  ['empty length', H + 'Content-Length:\r\n\r\nok'],
  ['length with text', H + 'Content-Length: 2 x\r\n\r\nok'],
  ['huge length', H + 'Content-Length: 99999999999999999999999\r\n\r\nok'],
  ['length above limit', H + 'Content-Length: 99999999\r\n\r\nok'],
  ['length too long', H + 'Content-Length: 3\r\n\r\nok'],
  ['bytes after body', H + 'Content-Length: 1\r\n\r\nok'],
  ['second answer after body', H + L + '\r\nok' + H + L + '\r\nno'],
  ['no length', H + '\r\nok'],
  ['chunked', H + C + '\r\n2\r\nok\r\n0\r\n\r\n'],
  ['one byte chunks', H + C + '\r\n' + '1\r\na\r\n'.repeat(20000) + '0\r\n\r\n'],
  ['chunk extension', H + C + '\r\n2;a=b\r\nok\r\n0\r\n\r\n'],
  ['chunk and length', H + C + L + '\r\n2\r\nok\r\n0\r\n\r\n'],
  ['length and chunk', H + L + C + '\r\n2\r\nok\r\n0\r\n\r\n'],
  ['chunk twice', H + C + C + '\r\n2\r\nok\r\n0\r\n\r\n'],
  ['identity', H + 'Transfer-Encoding: identity\r\n\r\nok'],
  ['gzip, chunked', H + 'Transfer-Encoding: gzip, chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n'],
  ['chunked, gzip', H + 'Transfer-Encoding: chunked, gzip\r\n\r\nok'],
  ['unknown coding', H + 'Transfer-Encoding: x\r\n\r\nok'],
  ['bad chunk size', H + C + '\r\nxx\r\nok\r\n0\r\n\r\n'],
  ['negative chunk size', H + C + '\r\n-2\r\nok\r\n0\r\n\r\n'],
  ['huge chunk size', H + C + '\r\nffffffffffffffffff\r\nok\r\n0\r\n\r\n'],
  ['chunk size with space', H + C + '\r\n2 \r\nok\r\n0\r\n\r\n'],
  ['chunk without end', H + C + '\r\n2\r\nokxx0\r\n\r\n'],
  ['missing last chunk', H + C + '\r\n2\r\nok\r\n'],
  ['LF chunks', H + C + '\r\n2\nok\n0\n\n'],
  ['trailers', H + C + '\r\n2\r\nok\r\n0\r\nLocation: /t\r\nETag: t\r\n\r\n'],
  ['trailer like a head', H + C + '\r\n2\r\nok\r\n0\r\nHTTP/1.1 299 x: y\r\nETag: t\r\n\r\n'],
  ['broken trailer', H + C + '\r\n2\r\nok\r\n0\r\nbroken\r\n\r\n'],
  ['large trailer', H + C + '\r\n2\r\nok\r\n0\r\na: ' + 'x'.repeat(70000) + '\r\n\r\n'],
  ['204 with body', 'HTTP/1.1 204 X\r\n' + L + '\r\nok'],
  ['304 with length', 'HTTP/1.1 304 X\r\n' + L + '\r\n'],
  ['compressed', H + 'Content-Encoding: gzip\r\n' + L + '\r\nok'],
  ['invalid UTF-8', H + L + '\r\n\xff\xfe'],
];
test('odd answers stay with their own request and are never wider than Node', async t => {
  const p = await peer(t, { response(req) {
    const raw = answers[+req.url.slice(1)][1];
    req.socket.end(Buffer.from(raw, 'latin1'));
  } });
  let release;
  const beside = await peer(t, { response(req, res) { res.write('a'); release = () => res.end('b'); } });
  const x = p.transport(), node = p.transport(false, { timeoutMs: 500, circuitBreaker: { failureThreshold: 1000 } }, baseline);
  const wide = p.transport(false, { circuitBreaker: { failureThreshold: 1000 } });
  const z = beside.transport(false, { timeoutMs: 20_000 });
  await x.request('GET', '/0');
  const original = pid(), wrong = [], narrower = [];
  const outcome = pending => pending.then(({ status, headers, body }) =>
    ({ status, headers: { ...headers }, body }), error => ({ error }));
  for (const [i, [label, , stricter]] of answers.entries()) {
    const n = beside.requests.length;
    const other = outcome(z.get('/'));
    while (beside.requests.length === n) await delay(1);
    const reference = await outcome(node.get('/' + i));
    const get = await outcome(wide.get('/' + i));
    const post = await outcome(wide.post('/' + i, 'body'));
    release();
    const neighbour = await other;
    const shown = x => x.error ? x.error.name + ' ' + (x.error.status ?? '') : JSON.stringify(x).slice(0, 150);
    const fail = why => wrong.push(label + ': ' + why + '\n  node ' + shown(reference) + '\n  get  ' + shown(get) + '\n  post ' + shown(post));
    if (pid() !== original || neighbour.body !== 'ab') { fail('the neighbour or the helper ended'); break; }
    const answered = reference.error?.status > 0 && reference.error.status < 600;
    if (reference.error && !answered || stricter) {
      if (!get.error || get.error.status) fail('GET must fail without an answer');
      if (!(post.error instanceof CsipWriteUnknownError)) fail('POST must be unknown');
    } else if (answered) {
      if (get.error?.status !== reference.error.status || get.error.name !== reference.error.name) fail('other error');
      if (post.error?.status !== reference.error.status) fail('other error');
    } else {
      if (!get.error) { try { assert.deepEqual(get, reference); } catch { fail('other result'); } }
      if (!post.error) { try { assert.deepEqual(post, reference); } catch { fail('other result'); } }
      if (get.error) { narrower.push(label);
        if (!(post.error instanceof CsipWriteUnknownError)) fail('POST must be unknown'); }
    }
  }
  assert.equal(wrong.length, 0, wrong.join('\n'));
  // Node reads these. curl does not, so the request fails on its own.
  assert.deepEqual(narrower, ['other protocol', 'leading blank line', '101 then 200', 'two locations',
    'gzip, chunked', 'chunked, gzip', 'unknown coding']);
  assert.equal(csipHelperStatus().state, 'ready');
});

test('the transport result wins over the deadline of the resource client', async t => {
  const p = await peer(t, { response(req, res) {
    req.resume().on('end', () => { if (req.url === '/ok') res.end('ok'); else res.write('part'); });
  } });
  const x = p.transport(false, { timeoutMs: 100 });
  assert(x.timeoutMs > 100);
  const resources = new ResourceClient({ transport: x, store: new MemorySessionStore() });
  for (let i = 0; i < 5; i++) {
    const n = p.requests.length;
    await assert.rejects(resources.createEndDevice('/edev', '1'.repeat(40)), { code: 'CSIP_WRITE_UNKNOWN', retryable: false });
    assert.equal(p.requests.length, n + 1);
  }
  // A stalled event loop makes both limits due at once.
  const late = resources.createEndDevice('/edev', '1'.repeat(40));
  late.catch(() => {});
  const n = p.requests.length;
  while (p.requests.length === n) await delay(1);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, x.timeoutMs + 200);
  await assert.rejects(late, { code: 'CSIP_WRITE_UNKNOWN' });
  const y = p.transport();
  const cancelled = new ResourceClient({ transport: y, store: new MemorySessionStore() }).createEndDevice('/edev', '1'.repeat(40));
  cancelled.catch(() => {});
  const m = p.requests.length;
  while (p.requests.length === m) await delay(1);
  y.close();
  await assert.rejects(cancelled, { code: 'CSIP_WRITE_UNKNOWN' });
});

test('a cancel or close around a failing name lookup leaves nothing unhandled', async t => {
  const p = await peer(t, { response(req, res) { res.writeHead(302, { location: '/next' }).end(); } });
  const failing = async () => { throw new Error('no name'); };
  await startCsipHelper();
  for (const end of ['cancel', 'close']) {
    // In the same tick, before the lookup starts
    const before = new AbortController();
    const x = p.transport(false, { resolveDns: failing });
    const early = x.request('GET', '/', { signal: before.signal });
    if (end === 'cancel') before.abort(); else x.close();
    await assert.rejects(early, { name: 'AbortError' });
    // Inside the resolver, and while it is working
    for (const wait of [0, 5]) {
      const during = new AbortController();
      const y = p.transport(false, { resolveDns: async () => {
        if (wait) setTimeout(stop, wait); else stop();
        await delay(2 * wait);
        throw new Error('no name');
      } });
      const stop = () => end === 'cancel' ? during.abort() : y.close();
      await assert.rejects(y.request('GET', '/', { signal: during.signal }), { name: 'AbortError' });
    }
    // After the redirect has been read and before its own lookup
    const hop = new AbortController();
    let lookups = 0;
    const z = p.transport(false, { resolveDns: async () => { if (lookups++) throw new Error('no name'); return [v4]; } });
    const answered = () => { if (end === 'cancel') hop.abort(); else z.close(); };
    subscribe('http.client.response.finish', answered);
    try { await assert.rejects(z.request('GET', '/', { signal: hop.signal }), { name: 'AbortError' }); }
    finally { unsubscribe('http.client.response.finish', answered); }
    assert.equal(lookups, 1);
  }
  await delay(20);
});

test('an unavailable helper never stands for a write that arrived', async t => {
  const arrived = new Set();
  const p = await peer(t, { response(req, res) { arrived.add(req.url); setTimeout(() => res.end('ok'), 3); } });
  const x = p.transport();
  const counts = {};
  for (let round = 0; round < 24; round++) {
    stopCsipHelper();
    await startCsipHelper();
    const writes = Array.from({ length: 40 }, (_, i) => '/' + round + '-' + i).map(path =>
      x.post(path, 'body').then(() => 'ok', error => error.code).then(code => [path, code]));
    await delay(round * 3);
    process.kill(pid(), 'SIGKILL');
    for (const [path, code] of await Promise.all(writes)) {
      counts[code] = (counts[code] ?? 0) + 1;
      if (code === 'CSIP_NATIVE_UNAVAILABLE') assert(!arrived.has(path), path);
      else assert(code === 'ok' || code === 'CSIP_WRITE_UNKNOWN', code);
    }
  }
  console.log('killed at 24 moments', JSON.stringify(counts));
  assert(counts.CSIP_NATIVE_UNAVAILABLE && counts.CSIP_WRITE_UNKNOWN && counts.ok);
  stopCsipHelper();
});

test('host names that curl or Node refuse stay with their own connection', async t => {
  const p = await peer(t, { response(req, res) { if (req.method === 'GET') res.end('ok'); else release = () => res.end('done'); } });
  let release;
  const port = p.origin.split(':').at(-1);
  const at = host => 'https://' + host + ':' + port;
  const trust = host => ({ baseUrl: at(host), serverTrust: { kind: 'connection-ca', origin: at(host) } });
  const refused = [..."!\"$&'()*+,;=`{}"].map(c => 'a' + c + 'b.fixture.invalid')
    .concat('.fixture.invalid', '.', '..', 'fixture.invalid..');
  for (const host of refused) {
    assert.throws(() => p.transport(false, trust(host)), { name: 'CsipConfigurationError' }, host);
    await assert.rejects(p.transport().get(at(host) + '/'), { name: 'CsipProtocolError' }, host);
  }
  for (const host of ['a_b.fixture.invalid', 'a~b.fixture.invalid', 'a-b.fixture.invalid']) {
    await assert.rejects(p.transport(false, trust(host)).get('/'), { verify: 62 }, host);
  }
  assert.equal((await p.transport(false, trust('fixture.invalid.')).get('/')).status, 200);
  // The helper itself keeps such an address inside one request.
  const original = pid(), n = p.requests.length;
  const write = p.transport().post('/slow', 'body');
  while (p.requests.length === n) await delay(1);
  for (const host of refused) {
    const reply = await supervisor.send(supervisor.lane(), { method: 'POST', url: { href: at(host) + '/', port }, address: v4, ieee: false,
      headers: [], body: 'x', key: client.key, certificate: client.cert, roots: root.cert,
      deadline: performance.now() + 2000, timeoutMs: 2000, limit: 1000, track: {} }, new AbortController().signal);
    assert(reply.code && !reply.sent, host);
  }
  release();
  assert.equal((await write).body, 'done');
  assert.equal(pid(), original);
});

test('the largest body, header and trust input stay with their own request', async t => {
  let size = 0;
  const p = await peer(t, { response(req, res) { req.on('data', c => { size += c.length; }).on('end', () => res.end('ok')); } });
  await p.transport().get('/');
  const original = pid();
  await p.transport(false, { timeoutMs: 20000 }).put('/', 'x'.repeat(8_100_000));
  assert.equal(size, 8_100_000);
  const x = p.transport();
  for (const [href, headers] of [['/' + 'p'.repeat(66000), {}], ['/', { a: 'x'.repeat(66000) }],
    ['/', Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['h' + i, 'x']))]]) {
    await assert.rejects(x.request('GET', href, { headers }), { name: 'CsipConfigurationError' });
  }
  const text = root.cert.toString();
  for (const bundle of ['none', text.slice(0, 200), text.replace(/\n[A-Z]/, '\n!'), client.key.toString()]) {
    await assert.rejects(p.transport(false, { tls: material(client, [Buffer.from(bundle)]) }).get('/'));
  }
  assert.equal((await p.transport(false, { tls: material(client, [root.cert, root.cert]) }).get('/')).status, 200);
  assert.equal(pid(), original);
});

test('a host pause after a cancel leaves a healthy helper alone', async t => {
  let release;
  const p = await peer(t, { response(req, res) { if (req.method === 'POST') release = () => res.end('done'); else if (req.url === '/open') res.end('ok'); } });
  const x = p.transport(false, { timeoutMs: 10_000 });
  await x.get('/open');
  const original = pid(), n = p.requests.length;
  const controller = new AbortController();
  const read = x.request('GET', '/', { signal: controller.signal }).catch(error => error.name);
  const write = x.post('/', 'body');
  while (p.requests.length < n + 2) await delay(1);
  await new Promise(resolve => setImmediate(() => {
    controller.abort();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    resolve();
  }));
  assert.equal(await read, 'AbortError');
  await delay(50);
  release();
  assert.equal((await write).body, 'done');
  assert.equal(pid(), original);
});

test('broken or missing executable never uses another transport', async t => {
  const { syncBuiltinESMExports } = await import('node:module');
  const children = process.getBuiltinModule('child_process');
  const spawn = children.spawn;
  const p = await peer(t);
  stopCsipHelper();
  try {
    for (const file of ['/missing', '/bin/true', '/bin/echo', '/opt/damaged-helper']) {
      children.spawn = (_, args, options) => spawn(file, args, options);
      syncBuiltinESMExports();
      await assert.rejects(p.transport().get('/'), CsipNativeUnavailableError);
      assert.equal(csipHelperStatus().state, 'unavailable');
      await assert.rejects(startCsipHelper(), CsipNativeUnavailableError, 'and waits before the next start');
      stopCsipHelper();
    }
  } finally { children.spawn = spawn; syncBuiltinESMExports(); }
  assert.equal(p.sessions.length, 0);
  await p.transport().get('/ok');
  assert.equal(p.sessions.length, 1);
});

test('bounded queue, cancel before write and release all slots', async t => {
  const full = Promise.withResolvers();
  const p = await peer(t, { response(req, res) {
    if (req.url === '/open') return res.end('ok');
    if (p.requests.length === 24) full.resolve();
  } });
  const x = p.transport();
  const abort = new AbortController();
  const pending = Array.from({ length: 88 }, () => x.request('GET', '/busy', { signal: abort.signal }));
  const results = Promise.allSettled(pending);
  await full.promise;
  await assert.rejects(x.post('/', 'overflow'), /queue full/);
  abort.abort();
  const outcomes = await results;
  assert(outcomes.every(x => x.status === 'rejected' && x.reason.name === 'AbortError'));
  assert.equal((await x.get('/open')).status, 200);
  assert.equal(p.requests.length, 25);
});

test('stalled helper is retired when it cannot acknowledge cancellation', async t => {
  const p = await peer(t);
  const original = pid();
  process.kill(original, 'SIGSTOP');
  await assert.rejects(p.transport(false, { timeoutMs: 100 }).get('/'), { name: 'CsipTimeoutError' });
  for (let i = 0; i < 40 && pid() === original; i++) await delay(50);
  assert.equal(csipHelperStatus().state, 'unavailable');
  assert.equal(p.requests.length, 0);
  stopCsipHelper();
  await p.transport().get('/open');
  assert.notEqual(pid(), original);
});

test('breaker failures and half-open probe stay connection scoped', async t => {
  const p = await peer(t);
  let answers = [];
  const x = p.transport(false, { circuitBreaker: { failureThreshold: 1, resetTimeoutMs: 80 },
    resolveDns: async () => { if (!answers.length) throw new Error(); return answers; } });
  await assert.rejects(x.get('/'), { name: 'CsipRetryableServerError' });
  await assert.rejects(x.get('/'), { name: 'CsipCircuitOpenError' });
  await p.transport().get('/independent');
  await delay(90);
  answers = [v4];
  const probe = x.get('/probe');
  await assert.rejects(x.get('/'), { name: 'CsipCircuitOpenError' });
  await probe;
  await x.get('/reset');
  assert.deepEqual(p.requests, ['GET /independent', 'GET /probe', 'GET /reset']);
});

for (const [name, factory] of [['native', undefined], ['node', baseline]]) {
  for (const second of ['/s/1','/s/2']) test(name + ' refuses duplicate Location headers ending in ' + second, { timeout: 10000 }, async t => {
    const { SubscriptionClient } = await import('/tmp/package/dist/subscriptions.js');
    const p = await peer(t, { response(_req, res) { res.writeHead(201, { location: ['/s/1', second] }).end(); } });
    const client = new SubscriptionClient(p.transport(false, {}, factory), '/s');
    await assert.rejects(client.post({ resource: '/a', callback: 'https://client.invalid/notice', limit: 1 }),
      error => error.status === 201 || (name === 'native' && error.cause?.curlCode === 8));
  });
}
