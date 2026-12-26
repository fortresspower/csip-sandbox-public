import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, test } from 'node:test';
import { createServer } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { startCsipHelper, csipHelperStatus, stopCsipHelper, CsipWriteUnknownError } from '/tmp/package/dist/tls-helper/index.js';
import { answer } from '/tmp/package/dist/tls-helper/protocol.js';
import { supervisor } from '/tmp/package/dist/tls-helper/supervisor.js';
import { authority, client, issue, listen, material, other, peer, root, server, v4 } from './fixtures.mjs';

// GET, PUT and POST may use a kept connection of their own transport. Nothing else may.
await startCsipHelper();
after(stopCsipHelper);
const pid = () => csipHelperStatus().pid;
const files = () => readdirSync('/proc/' + pid() + '/fd').length;

const plain = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';

// Notes for each request which connection it used, and when a connection ended.
async function counting(t, { answer = (req, res) => res.end('ok'), ...options } = {}) {
  const numbers = new Map(), used = [], ended = [];
  const p = await peer(t, { ...options, response(req, res) {
    if (!numbers.has(req.socket)) {
      const number = numbers.size + 1;
      numbers.set(req.socket, number);
      req.socket.once('close', () => ended.push({ number, time: performance.now() }));
    }
    used.push([numbers.get(req.socket), req.method + ' ' + req.url, req.socket, req.socket.localAddress]);
    answer(req, res);
  } });
  return { ...p, used, ended, order: () => used.map(([number]) => number).join(' ') };
}

test('GET, PUT and POST share a connection, DELETE always opens its own', async t => {
  const p = await counting(t);
  const x = p.transport();
  for (const method of ['GET', 'GET', 'POST', 'PUT', 'DELETE', 'GET', 'POST', 'GET']) await x.request(method, '/');
  assert.equal(p.order(), '1 1 1 1 2 1 1 1');
  assert.equal(p.sessions.length, 2);
  await delay(20);
  assert.deepEqual(p.ended.map(({ number }) => number), [2]);
});

test('a write takes a connection only within two seconds after its last use', async t => {
  const p = await counting(t);
  p.service.keepAliveTimeout = 60_000;
  const [x, y, z] = [p.transport(), p.transport(), p.transport()];
  const numbers = path => p.used.filter(([, line]) => line.endsWith(path)).map(([number]) => number);
  await Promise.all([x.get('/x'), y.post('/y', 'body'), z.put('/z', 'body')]);
  await delay(1700);
  await Promise.all([x.post('/x', 'body'), y.put('/y', 'body')]);
  await delay(500);
  await Promise.all([y.post('/y', 'body'), z.get('/z')]);
  for (const [path, count] of [['/x', 2], ['/y', 3], ['/z', 2]]) {
    assert.equal(numbers(path).length, count);
    assert.equal(new Set(numbers(path)).size, 1, path);
  }
  await delay(2100);
  await Promise.all([x.post('/x', 'body'), y.put('/y', 'body'), z.get('/z')]);
  assert.notEqual(numbers('/x')[2], numbers('/x')[1]);
  assert.notEqual(numbers('/y')[3], numbers('/y')[2]);
  assert.equal(new Set(numbers('/z')).size, 1, 'the rule for GET stays');
  await x.get('/x');
  assert.equal(numbers('/x')[3], numbers('/x')[2], 'the new one took the place of the old one');
  await delay(20);
  assert.equal(p.ended.length, 2);
});

// A server of plain sockets behind TLS, so that every byte of a request can be counted and
// the connection can be cut at any moment. Only complete heads of writes count as copies.
async function cutting(t, cut) {
  let sessions = 0;
  const copies = [], raw = new Map();
  const service = createServer({ key: server.key, cert: server.cert }, socket => {
    socket.reset = () => raw.get(socket.remotePort).resetAndDestroy();
    const number = ++sessions;
    let text = '';
    socket.setNoDelay().on('error', () => {}).on('data', data => {
      text += data.toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      if (at < 0) return;
      const length = +(/content-length: (\d+)/i.exec(text)?.[1] ?? 0), got = text.length - at - 4;
      const line = text.slice(0, text.indexOf(' HTTP'));
      if (!line.startsWith('GET') && !socket.noted) { socket.noted = true; copies.push([number, line]); }
      if (!line.startsWith('GET') && cut(socket, got, length)) return;
      if (got < length) return;
      text = '';
      socket.noted = false;
      socket.write(plain);
    });
  });
  service.prependListener('connection', socket => raw.set(socket.remotePort, socket));
  const port = await listen(service);
  t.after(() => service.close());
  const base = await peer(t);
  const baseUrl = 'https://fixture.invalid:' + port;
  return { copies, sessions: () => sessions, transport: options => base.transport(false, { baseUrl, timeoutMs: 1500, ...options,
    circuitBreaker: { failureThreshold: 1000 }, serverTrust: { kind: 'connection-ca', origin: baseUrl } }) };
}

for (const kept of [true, false]) test('a write is sent at most once on a ' + (kept ? 'kept' : 'new') + ' connection', async t => {
  const cuts = {
    'closes after the whole write': (socket, got, length) => got === length && socket.end(),
    'resets after the whole write': (socket, got, length) => got === length && (socket.reset(), true),
    'resets in the middle of the body': (socket, got) => got > 0 && (socket.reset(), true),
    'closes after the head': socket => socket.destroy(),
    'answers half': (socket, got, length) => got === length && socket.end(plain.slice(0, 30)),
    'answers half of the body': (socket, got, length) => got === length && socket.end(plain.slice(0, -1)),
    'answers without an end': (socket, got, length) => got === length && socket.write(plain.slice(0, -1)),
  };
  for (const [label, cut] of Object.entries(cuts)) {
    const p = await cutting(t, cut);
    for (const method of ['PUT', 'POST']) for (const body of ['body', 'x'.repeat(3 << 20)]) {
      const x = p.transport();
      if (kept) await x.get('/');
      const before = p.sessions(), n = p.copies.length;
      await assert.rejects(x.request(method, '/w', { body }), { code: 'CSIP_WRITE_UNKNOWN', sent: true }, label);
      await delay(30);
      assert.equal(p.copies.length, n + 1, label + ' ' + method);
      assert.equal(p.sessions(), before + (kept ? 0 : 1), label + ', not even another connection');
      assert.equal((await x.get('/')).body, 'ok');
    }
  }
});

test('a kept connection that closes before the write arrives', async t => {
  // The end is known before the write: it goes out once, on a new connection.
  const p = await counting(t);
  const x = p.transport();
  for (const method of ['POST', 'PUT']) {
    await x.get('/before');
    const n = p.used.length;
    p.used[n - 1][2].destroy();
    await delay(20);
    await x.request(method, '/w', { body: 'body' });
    assert.equal(p.used.length, n + 1);
    assert.notEqual(p.used[n][0], p.used[n - 1][0]);
  }
  // Both at the same moment: whatever happens, never two copies, and no error without a reason.
  const q = await counting(t);
  const counts = {};
  await Promise.all(Array.from({ length: 8 }, async (_, lane) => {
    const y = q.transport(false, { circuitBreaker: { failureThreshold: 1000 } });
    for (let i = 0; i < 60; i++) {
      await y.get('/before' + lane);
      const socket = q.used.findLast(([, line]) => line === 'GET /before' + lane)[2];
      const path = '/' + lane + '-' + i;
      setTimeout(() => socket.destroy(), Math.random() * 2);
      const result = await y.post(path, 'body').then(() => 'ok', error => error.code);
      const arrived = q.used.filter(([, line]) => line === 'POST ' + path).length;
      assert(arrived <= 1 && (result === 'CSIP_WRITE_UNKNOWN' || result === 'ok' && arrived === 1), result + ' ' + arrived);
      counts[result + ' ' + arrived] = (counts[result + ' ' + arrived] ?? 0) + 1;
    }
  }));
  console.log('480 writes while the server closes', JSON.stringify(counts));
  assert(counts['CSIP_WRITE_UNKNOWN 0'] || counts['CSIP_WRITE_UNKNOWN 1'], 'the moment was never hit');
});

test('a write on a kept connection obeys the rules of a GET', async t => {
  // Address, close, owner and time limit
  const p = await counting(t, { ip: '0.0.0.0', answer(req, res) { if (req.url !== '/slow') res.end('ok'); } });
  let at = v4;
  const x = p.transport(false, { timeoutMs: 300, resolveDns: async () => [at] });
  await x.get('/');
  at = '127.0.0.2';
  await x.post('/', 'body');
  assert.equal(p.order(), '1 2');
  at = '10.0.0.1';
  await assert.rejects(x.post('/', 'body'), { name: 'CsipProtocolError', sent: false });
  at = '127.0.0.2';
  await assert.rejects(x.post('/slow', 'body'), { code: 'CSIP_WRITE_UNKNOWN' });
  await x.post('/', 'body');
  assert.equal(p.order(), '1 2 2 3');
  const here = { resolveDns: async () => [v4] };
  const y = p.transport(false, here), z = p.transport(true, here);
  await y.post('/', 'body');
  await z.post('/', 'body');
  assert.equal(p.order(), '1 2 2 3 4 5');
  await assert.rejects(p.transport(false, { ...here, tls: material(client, [other.cert]) }).post('/', 'body'), { curlCode: 60 });
  assert.equal(p.used.length, 6);
  // The certificate of the server ends within the two seconds.
  const q = await counting(t, { identity: issue(root, { seconds: 3 }) });
  const w = q.transport();
  await delay(1500);
  await w.get('/');
  await delay(1700);
  await assert.rejects(w.post('/', 'body'), { verify: 10, sent: false });
  assert.equal(q.used.length, 1);
});

test('two transports to the same address never share a connection', async t => {
  const second = issue(root);
  for (const [label, options, ieee] of [
    ['same material', {}], ['other client certificate', { tls: material(second) }],
    ['more roots', { tls: material(client, [root.cert, other.cert]) }], ['IEEE field', {}, true],
  ]) {
    const p = await counting(t, { version: 'TLSv1.3' });
    const x = p.transport(), y = p.transport(ieee, options);
    for (let i = 0; i < 4; i++) await Promise.all([x.get('/x'), y.get('/y')]);
    const connections = path => new Set(p.used.filter(([, line]) => line === 'GET ' + path).map(([number]) => number));
    assert.equal(connections('/x').size, 1, label);
    assert.equal(connections('/y').size, 1, label);
    assert.equal(p.sessions.length, 2, label);
    for (const [, line, socket] of p.used) {
      const expected = line.endsWith('y') && options.tls?.certificate === second.cert ? second : client;
      assert(expected.cert.toString().includes(socket.getPeerCertificate().raw.toString('base64').slice(0, 60)), label);
    }
  }
  // Roots that do not accept the server find no connection of a transport that does.
  const p = await counting(t);
  await p.transport().get('/');
  await assert.rejects(p.transport(false, { tls: material(client, [other.cert]) }).get('/'), { curlCode: 60 });
  assert.equal(p.used.length, 1);
});

test('the helper itself compares the owner of a connection', async t => {
  const p = await counting(t, { version: 'TLSv1.3', ip: '0.0.0.0' });
  const lane = supervisor.lane(), second = issue(root);
  const send = async (change = {}) => {
    const reply = await supervisor.send(change.lane ?? lane, { method: 'GET', url: new URL(p.origin), address: v4, ieee: false,
      headers: [], body: '', key: client.key, certificate: client.cert, roots: root.cert,
      deadline: performance.now() + 2000, timeoutMs: 2000, limit: 1000, track: {}, ...change, lane: undefined }, new AbortController().signal);
    await answer('GET', reply);
    reply.settle(true);
  };
  await send();
  await send();
  assert.equal(p.order(), '1 1');
  // Each change differs from the owner of the connection that is kept at that time.
  for (const change of [{ key: second.key, certificate: second.cert }, { ieee: true }, { roots: Buffer.concat([root.cert, other.cert]) },
    { address: '127.0.0.2' }, { url: new URL(p.origin.replace('fixture.invalid', v4)) }, { lane: supervisor.lane() }]) {
    const before = p.sessions.length;
    await send(change);
    await send(change);
    assert.equal(p.sessions.length, before + 1, Object.keys(change).join());
    if (!change.lane) await send();
  }
});

test('the address check runs for each request, another address means another connection', async t => {
  const p = await counting(t, { ip: '0.0.0.0' });
  let at = v4, checks = 0;
  const x = p.transport(false, { resolveDns: async () => { checks++; return [at]; } });
  for (at of [v4, v4, '127.0.0.2', '127.0.0.2', v4]) await x.get('/');
  assert.equal(p.order(), '1 1 2 2 3');
  assert.equal(checks, 5);
  assert.deepEqual(p.used.map(([, , , address]) => address), [v4, v4, '127.0.0.2', '127.0.0.2', v4]);
  at = '10.0.0.1';
  await assert.rejects(x.get('/'), { name: 'CsipProtocolError' });
  assert.equal(p.used.length, 5);
});

test('close ends the kept connections, a renewed client certificate gets a new one', async t => {
  const p = await counting(t);
  const x = p.transport(), y = p.transport();
  await Promise.all([x.get('/'), x.get('/'), y.get('/')]);
  assert.equal(p.sessions.length, 3);
  const busy = files();
  x.close();
  const start = performance.now();
  while (p.ended.length < 2) { assert(performance.now() - start < 500); await delay(1); }
  assert.equal(files(), busy - 6, 'socket, certificate and key of both connections');
  const renewed = issue(root);
  await p.transport(false, { tls: material(renewed) }).get('/');
  assert.notEqual(p.sessions[3].fingerprint, p.sessions[0].fingerprint);
  await y.get('/');
  assert.equal(p.sessions.length, 4);
});

test('a kept connection that dies under a request: GET goes on, a write is never repeated', async t => {
  let cut = false;
  const p = await counting(t, { answer(req, res) { if (cut) { cut = req.method !== 'GET'; req.socket.destroy(); } else res.end('ok'); } });
  const x = p.transport();
  await x.get('/first');
  cut = true;
  assert.equal((await x.get('/second')).body, 'ok');
  assert.deepEqual(p.used.map(([number, line]) => number + ' ' + line), ['1 GET /first', '1 GET /second', '2 GET /second']);
  cut = true;
  for (const method of ['POST', 'PUT', 'DELETE']) await assert.rejects(x.request(method, '/' + method), CsipWriteUnknownError);
  assert.deepEqual(p.used.slice(3).map(([number, line]) => number + ' ' + line), ['2 POST /POST', '3 PUT /PUT', '4 DELETE /DELETE']);
  // The next connection is checked like the first one.
  cut = false;
  await x.get('/third');
  p.service.setSecureContext({ ...issue(authority('', null)), ca: root.cert });
  cut = true;
  await assert.rejects(x.get('/fourth'), { curlCode: 60 });
  assert.equal(p.used.filter(([, line]) => line === 'GET /fourth').length, 1);
});

test('a server that keeps closing gets each write once', async t => {
  const p = await counting(t, { answer(req, res) {
    res.setHeader('connection', 'keep-alive');
    res.end('ok', () => Math.random() < 0.4 && setTimeout(() => req.socket.destroy(), Math.random() * 10));
  } });
  const x = p.transport();
  const results = await Promise.all(Array.from({ length: 8 }, async (_, lane) => {
    let bad = 0, unknown = 0;
    for (let i = 0; i < 100; i++) {
      const path = '/' + lane + '-' + i;
      await (i % 4 === 3 ? x.post(path, 'body') : x.get(path)).catch(error => { if (error.code === 'CSIP_WRITE_UNKNOWN') unknown++; else { bad++; console.log(path, error.message); } });
      await delay(Math.random() * 5);
    }
    return [bad, unknown];
  }));
  assert(results.every(([bad]) => !bad));
  const unknown = results.reduce((sum, [, n]) => sum + n, 0);
  const writes = p.used.filter(([, line]) => line.startsWith('POST')).map(([, line]) => line);
  assert(writes.length <= 200 && writes.length >= 200 - unknown);
  assert.equal(new Set(writes).size, writes.length, 'none twice');
  const connections = p.sessions.length;
  console.log('800 requests between closing connections used', connections, 'connections,', unknown, 'writes unknown,', writes.length, 'arrived');
  assert(connections > 20 && connections < 750, 'some were kept and some closed');
});

test('a connection ends with the first certificate that it relies on', async t => {
  const short = () => ({ seconds: 3 });
  const p = await counting(t, { identity: issue(root, short()) });
  const q = await counting(t, { identity: issue(authority('', root, short())) });
  const r = await counting(t);
  const [x, y, z] = [p.transport(), q.transport(), r.transport(false, { tls: material(issue(root, short())) })];
  await Promise.all([x.get('/'), y.get('/'), z.get('/')]);
  p.service.setSecureContext({ key: server.key, cert: server.cert, ca: root.cert });
  await delay(4200);
  for (const [label, peer] of Object.entries({ server: p, intermediate: q, client: r })) assert.equal(peer.ended.length, 1, label);
  assert.equal((await x.get('/renewed')).body, 'ok');
  await assert.rejects(y.get('/'), { verify: 10 });
  await assert.rejects(z.get('/'), { name: 'CsipAuthenticationError' });
  assert.equal(p.sessions.length, 2);
  assert.equal(q.used.length + r.used.length, 2);
});

test('a connection ends fifteen seconds after its last use', async t => {
  const p = await counting(t);
  p.service.keepAliveTimeout = 60_000;
  const x = p.transport(), y = p.transport();
  await Promise.all([x.get('/'), y.get('/')]);
  await delay(3000);
  await y.get('/');
  const last = performance.now();
  while (p.ended.length < 2) { assert(performance.now() - last < 17_000); await delay(10); }
  const [first, second] = p.ended.map(({ time }) => Math.round(time - last));
  console.log('ended after', first + 3000, second, 'ms without use');
  assert(first > 11_900 && first < 13_300 && second > 14_900 && second < 16_300);
});

test('any fault of an answer ends the connection', async t => {
  const answers = {
    good: [plain], chunked: ['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n'],
    'bytes after the body': [plain + 'x'], 'two answers': [plain + plain.replace('ok', 'no')],
    'late second answer': [plain, plain.replace('ok', 'no')], 'HTTP/1.0': [plain.replace('1.1', '1.0')],
    'refused by Node': [plain.replace('OK\r\n', 'OK\r\na : b\r\n')], 'status 600': [plain.replace('200', '600')],
    'asks to close': [plain.replace('OK\r\n', 'OK\r\nConnection: close\r\n')], 'too large': [plain.replace(': 2', ': 2000')],
    'never complete': [plain.replace(': 2', ': 3')],
  };
  let sessions = 0, last;
  const service = createServer({ key: server.key, cert: server.cert }, socket => {
    sessions++;
    socket.setNoDelay().on('error', () => {}).on('data', data => {
      last = decodeURI(String(data).split(' ')[1].slice(1));
      const [now, later] = answers[last] ?? [plain];
      socket.write(now);
      if (later) setTimeout(() => socket.write(later), 10);
    });
  });
  const port = await listen(service);
  t.after(() => service.close());
  const baseUrl = 'https://fixture.invalid:' + port;
  const base = await peer(t);
  const transport = options => base.transport(false, { ...options, baseUrl, serverTrust: { kind: 'connection-ca', origin: baseUrl } });
  for (const label of Object.keys(answers)) {
    const x = transport({ maxResponseBytes: 1000, timeoutMs: 300 });
    await x.get('/before');
    const n = sessions;
    await x.get('/' + encodeURI(label)).catch(() => {});
    await delay(30);
    for (let i = 0; i < 3; i++) assert.equal((await x.get('/next')).body, 'ok', label);
    assert.equal(sessions, n + (['good', 'chunked'].includes(label) ? 0 : 1), label);
    x.close();
  }
  // A cancel as well
  const x = transport(), stop = new AbortController();
  await x.get('/before');
  const n = sessions;
  const pending = x.request('GET', '/never%20complete', { signal: stop.signal });
  while (last !== 'never complete') await delay(1);
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await x.get('/next');
  assert.equal(sessions, n + 1);
});

test('at most 24 kept for a transport and 192 in the helper', async t => {
  let open = 0, most = 0;
  const p = await counting(t);
  p.service.on('secureConnection', socket => { most = Math.max(most, ++open); socket.once('close', () => open--); });
  const x = p.transport();
  await Promise.all(Array.from({ length: 80 }, (_, i) => i % 3 ? x.get('/') : x.post('/', 'body')));
  await delay(50);
  assert(open <= 24, open + ' kept');
  x.close();
  const many = Array.from({ length: 10 }, () => p.transport());
  for (let round = 0; round < 3; round++) {
    for (const y of many) await Promise.all(Array.from({ length: 24 }, () => y.get('/')));
  }
  await delay(50);
  console.log('kept with 10 transports', open, 'files', files());
  assert.equal(open, 192);
  assert(files() < 600, 'below the 640 that the helper asks for');
});
