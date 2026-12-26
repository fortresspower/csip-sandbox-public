import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startCsipHelper, csipHelperStatus, stopCsipHelper } from '/tmp/package/dist/tls-helper/index.js';
import { listen, peer } from './fixtures.mjs';

// Several transports of one process share the helper, but not their places in it.
await startCsipHelper();
after(stopCsipHelper);
const pid = () => csipHelperStatus().pid;
const settled = promise => promise.then(({ body }) => body, error => error.code ?? error.name);
const until = async done => {
  for (const end = performance.now() + 5000; !done(); await delay(1)) assert(performance.now() < end, 'waited in vain');
};

// Holds every request until the test answers it.
async function holding(t) {
  const open = [];
  const p = await peer(t, { response(req, res) {
    if (req.url === '/open') return res.end('ok');
    open.push({ path: req.url, end: () => res.end('ok') });
  } });
  return { ...p, open };
}

test('seven transports whose servers never answer do not slow down another', async t => {
  const silent = createServer(socket => socket.on('error', () => {}).resume());
  let connections = 0;
  silent.on('connection', () => connections++);
  const port = await listen(silent);
  t.after(() => silent.close());
  const p = await peer(t, { response: (req, res) => setTimeout(() => res.end('ok'), 10) });
  const x = p.transport();
  async function fifty() {
    const start = performance.now();
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (next++ < 50) await x.get('/'); }));
    return performance.now() - start;
  }
  await fifty();
  const alone = [], beside = [];
  for (let repeat = 0; repeat < 7; repeat++) {
    alone.push(await fifty());
    const quiet = Array.from({ length: 7 }, () => p.transport(false,
      { baseUrl: 'https://fixture.invalid:' + port, serverTrust: undefined, timeoutMs: 20_000 }));
    const waiting = quiet.flatMap(q => Array.from({ length: 24 }, () => settled(q.get('/'))));
    await until(() => connections === 168 * (repeat + 1));
    beside.push(await fifty());
    for (const q of quiet) q.close();
    assert.deepEqual(new Set(await Promise.all(waiting)), new Set([20])); // AbortError
  }
  const median = list => list.toSorted((a, b) => a - b)[3];
  console.log('50 requests alone / beside 168 silent ones, ms', alone.map(Math.round).join(' '), '/', beside.map(Math.round).join(' '));
  assert(median(beside) < 1.2 * median(alone));
});

test('a full helper gives free places to the transports in turn', async t => {
  const p = await holding(t);
  const pending = [];
  const send = (x, path, n) => { for (let i = 0; i < n; i++) pending.push(settled(x.get(path + i))); };
  for (let i = 0; i < 8; i++) send(p.transport(), '/busy' + i + '-', 25);
  await until(() => p.open.length === 192);
  await delay(100);
  assert.equal(p.open.length, 192, '24 for each of eight transports');
  assert(!p.open.some(({ path }) => path.endsWith('-24')));
  const files = readdirSync('/proc/' + pid() + '/fd').length;
  // The last requests go first and leave eight full transports without a queue.
  for (let i = 0; i < 8; i++) { p.open.splice(p.open.findIndex(({ path }) => path === '/busy' + i + '-0'), 1)[0].end(); }
  await until(() => p.open.filter(({ path }) => path.endsWith('-24')).length === 8);
  const held = p.open.splice(0);
  const x = p.transport(), y = p.transport(), z = p.transport();
  send(x, '/x', 8);
  send(y, '/y', 2);
  send(z, '/z', 3);
  await delay(50);
  assert.equal(p.open.length, 0);
  for (let i = 1; i <= 13; i++) { held.shift().end(); await until(() => p.open.length === i); }
  assert.equal(p.open.map(({ path }) => path.slice(1)).join(' '), 'x0 y0 z0 x1 y1 z1 x2 z2 x3 x4 x5 x6 x7');
  for (const { end } of [...held, ...p.open]) end();
  assert.deepEqual(new Set(await Promise.all(pending)), new Set(['ok']));
  console.log('open files with 192 active', files);
});

test('queue, cancel and close of one transport leave the others alone', async t => {
  const p = await holding(t);
  const x = p.transport(), y = p.transport(), z = p.transport();
  const original = pid();
  const cancel = new AbortController();
  const all = (x, n, options) => Array.from({ length: n }, () => settled(x.request('GET', '/held', options)));
  const mine = all(x, 88), others = all(y, 88), third = all(z, 88, { signal: cancel.signal });
  await until(() => p.open.length === 72);
  for (const full of [x, y, z]) await assert.rejects(full.get('/open'), /queue full/);
  assert.equal(await settled(p.transport().get('/open')), 'ok', 'a new transport has its own queue');
  x.close();
  cancel.abort();
  assert.deepEqual(new Set(await Promise.all([...mine, ...third])), new Set([20]));
  assert.equal(await settled(z.get('/open')), 'ok');
  await assert.rejects(y.get('/open'), /queue full/);
  const timer = setInterval(() => { for (const { end } of p.open.splice(0)) end(); }, 5);
  t.after(() => clearInterval(timer));
  assert.deepEqual(await Promise.all(others), Array(88).fill('ok'));
  assert.equal(pid(), original);
});

test('a killed helper gives each transport its own error', async t => {
  const p = await holding(t);
  const [reader, writer, queue, idle] = Array.from({ length: 4 }, () => p.transport());
  const read = settled(reader.get('/read'));
  const write = settled(writer.post('/write', 'body'));
  const active = Array.from({ length: 24 }, () => settled(queue.put('/put', 'body')));
  await until(() => p.open.length === 26);
  const waiting = [settled(queue.post('/never', 'body')), settled(queue.get('/never'))];
  await delay(20);
  process.kill(pid(), 'SIGKILL');
  assert.equal(await read, 'CSIP_NATIVE_UNAVAILABLE');
  assert.equal(await write, 'CSIP_WRITE_UNKNOWN');
  assert.deepEqual(await Promise.all(active), Array(24).fill('CSIP_WRITE_UNKNOWN'));
  assert.deepEqual(await Promise.all(waiting), Array(2).fill('CSIP_NATIVE_UNAVAILABLE'));
  assert(!p.requests.some(line => line.endsWith('/never')));
  await delay(150);
  // Nothing of the old helper still counts: each transport has its 24 places.
  p.open.length = 0;
  const again = [reader, writer, queue, idle].flatMap(x => Array.from({ length: 24 }, () => settled(x.get('/again'))));
  await until(() => p.open.length === 96);
  for (const { end } of p.open) end();
  assert.deepEqual(await Promise.all(again), Array(96).fill('ok'));
});

test('large limits and bodies take fewer places, and only of their own transport', async t => {
  const p = await holding(t);
  const large = { maxResponseBytes: 8 << 20 };
  const x = p.transport(false, large), y = p.transport();
  const pending = [];
  const send = (x, path, n, body) => { for (let i = 0; i < n; i++) pending.push(settled(x.request(body ? 'PUT' : 'GET', path, { body }))); };
  const count = path => p.open.filter(request => request.path === path).length;
  send(x, '/large', 8);
  send(y, '/body', 8, 'x'.repeat(7 << 20));
  await until(() => p.open.length === 6);
  for (let i = 0; i < 10; i++) send(p.transport(false, large), '/more', 4);
  await until(() => count('/more') === 18);
  // 24 large answers or bodies fill the helper. Small ones wait as well, but not for one silent transport alone.
  send(p.transport(), '/small', 8);
  await delay(50);
  assert.deepEqual([count('/large'), count('/body'), count('/more'), count('/small')], [3, 3, 18, 0]);
  const timer = setInterval(() => { for (const { end } of p.open.splice(0)) end(); }, 5);
  t.after(() => clearInterval(timer));
  assert.deepEqual(new Set(await Promise.all(pending)), new Set(['ok']));
});

test('a body that never fits is refused at once, every other request can start', async t => {
  const M = 1 << 20;
  let received = 0;
  const p = await peer(t, { response(req, res) { req.on('data', chunk => { received += chunk.length; }).on('end', () => res.end('ok')); } });
  const refused = { name: 'CsipConfigurationError', message: 'Request exceeds helper limits' };
  for (const [limit, body] of [[1, 9 * M], [1, 15.5 * M], [8, 8.5 * M], [8, 8 * M + 1], [8, 'é'.repeat(4 * M + 1)],
    // The largest limit with the largest body. It starts, and only its frame is too large.
    [8, 8 * M]]) {
    const x = p.transport(false, { maxResponseBytes: limit * M, timeoutMs: 4000, circuitBreaker: { failureThreshold: 1 } });
    const start = performance.now();
    const write = assert.rejects(x.post('/', typeof body === 'string' ? body : 'x'.repeat(body)), refused);
    assert.equal((await x.get('/')).body, 'ok');
    await write;
    assert(performance.now() - start < 2000, limit + ' ' + body);
  }
  assert.equal(received, 0);
  const x = p.transport(false, { maxResponseBytes: 8 * M, timeoutMs: 10_000 });
  await x.put('/', 'x'.repeat(8 * M - 10_000));
  assert.equal(received, 8 * M - 10_000);
});

test('a cancel while large answers fill the pipe leaves the helper alone', async t => {
  const answer = Buffer.alloc(8 << 20, 'x');
  let taken = 0;
  const p = await peer(t, { response(req, res) {
    if (req.url === '/held') return res.write('a');
    res.once('close', () => taken++).end(answer);
  } });
  const original = pid();
  const controller = new AbortController();
  const held = settled(p.transport().request('GET', '/held', { signal: controller.signal }));
  await until(() => p.requests.length === 1);
  const all = Array.from({ length: 11 }, () => p.transport(false, { maxResponseBytes: 8 << 20, timeoutMs: 20_000 }))
    .flatMap(x => [x.get('/large'), x.get('/large')]);
  // A busy host reads one piece in each turn, so the acknowledgement comes long after a second.
  let busy = true;
  (function work() {
    for (const end = performance.now() + 2; performance.now() < end;);
    if (busy) setImmediate(work);
  })();
  t.after(() => { busy = false; });
  await until(() => taken > 10);
  controller.abort();
  assert.equal(await held, 20);
  for (const { body } of await Promise.all(all)) assert.equal(body.length, 8 << 20);
  assert.equal(pid(), original);
});
