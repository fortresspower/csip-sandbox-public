import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startCsipHelper, csipHelperStatus, stopCsipHelper } from '/tmp/package/dist/tls-helper/index.js';
import { supervisor } from '/tmp/package/dist/tls-helper/supervisor.js';
import { peer } from './fixtures.mjs';

// Whatever ends a request, its place in the helper is free afterwards.
await startCsipHelper();
const pid = () => csipHelperStatus().pid;
const lanes = [], lane = supervisor.lane;
supervisor.lane = function () { const made = lane.call(this); lanes.push(made); return made; };
const until = async done => {
  for (const end = performance.now() + 5000; !done(); await delay(1)) assert(performance.now() < end, 'waited in vain');
};
const idle = async () => {
  for (const end = performance.now() + 1000; supervisor.active.size; await delay(1)) {
    assert(performance.now() < end, supervisor.active.size + ' places lost');
  }
};
const settled = promise => promise.then(({ body }) => body, error => error.code ?? error.name);
const methods = ['GET', 'POST', 'PUT'];
const text = 'x'.repeat(1000);

// A server that answers at once, except /hold and what special() takes.
async function setup(t, special = () => false) {
  // Each test has its own helper, so that none suffers from another.
  stopCsipHelper();
  await startCsipHelper();
  let open = [];
  const p = await peer(t, { response(req, res) {
    if (special(req, res)) return;
    if (req.url === '/hold') open.push(res); else req.resume().on('end', () => res.end(text));
  } });
  // No request counts any more, and all 24 places can be used at once.
  async function free(x, label) {
    await idle();
    assert.deepEqual([supervisor.active.size, supervisor.bytes, supervisor.lanes.size], [0, 0, 0], label);
    for (const { active, bytes, waiting } of lanes) assert.deepEqual([active, bytes, waiting.size], [0, 0, 0], label);
    const all = Array.from({ length: 24 }, () => settled(x.get('/hold')));
    await until(() => open.length === 24);
    for (const res of open.splice(0)) res.end('ok');
    assert.deepEqual(await Promise.all(all), Array(24).fill('ok'), label);
  }
  return { ...p, free };
}

// Sends the requests and returns when every one of their good answers has left the
// helper. The supervisor sees them only after release().
async function held(requests) {
  const { stdout } = supervisor.child;
  const [read] = stdout.listeners('data');
  let bytes = Buffer.alloc(0);
  const collect = chunk => { bytes = Buffer.concat([bytes, chunk]); };
  stdout.off('data', read).on('data', collect);
  const results = requests.map(send => settled(send()));
  await until(() => bytes.toString('latin1').split(text).length === requests.length + 1);
  return { results, release() { stdout.off('data', collect).on('data', read); read(bytes); } };
}

// The test runner takes every uncaught error as a failure, so a process of its own plays this host.
if (process.argv[2] === 'throwing') {
  let thrown = 0;
  process.on('uncaughtException', () => thrown++);
  const fail = () => { throw new Error('listener of the host'); };
  subscribe('http.client.request.start', fail);
  subscribe('http.client.response.finish', fail);
  const p = await setup({ after() {} });
  const x = p.transport();
  for (const crossing of [false, true]) {
    const stop = new AbortController();
    stop.signal.addEventListener('abort', fail);
    const { results, release } = await held(Array.from({ length: 8 }, (_, i) => () => x.request(methods[i % 3], '/', { signal: stop.signal })));
    if (crossing) stop.abort();
    release();
    await Promise.all(results);
    await p.free(x, 'throwing listeners');
  }
  console.log('PLACES FREE, thrown', thrown);
  process.exit();
}
after(stopCsipHelper);

test('a cancel that crosses the answer gives the place back', async t => {
  const p = await setup(t);
  const original = pid(), x = p.transport();
  const counts = {};
  const note = async results => { for (const result of await Promise.all(results)) counts[result] = (counts[result] ?? 0) + 1; };
  for (let round = 0; round < 45; round++) {
    const stop = new AbortController();
    const { results, release } = await held(Array.from({ length: 8 }, (_, i) =>
      () => x.request(methods[(round + i) % 3], '/', { signal: stop.signal })));
    stop.abort();
    release();
    await note(results);
    await idle();
  }
  await p.free(x, 'one transport');
  // The whole helper at once
  const many = Array.from({ length: 8 }, () => p.transport());
  const stop = new AbortController();
  const { results, release } = await held(many.flatMap(y => Array.from({ length: 24 }, (_, i) =>
    () => y.request(methods[i % 3], '/', { signal: stop.signal }))));
  stop.abort();
  release();
  await note(results);
  for (const y of [x, ...many]) await p.free(y, 'eight transports');
  assert.equal(pid(), original);
  console.log('cancelled with the answer on its way', JSON.stringify(counts));
  assert.deepEqual(Object.keys(counts).sort(), ['20', 'CSIP_WRITE_UNKNOWN']); // 20 is AbortError
  assert.equal(p.requests.filter(line => line.endsWith(' /')).length, 552, 'each request arrived once');
});

test('a deadline, close and stop with the answer on its way or being read give the place back', async t => {
  const p = await setup(t);
  for (const method of methods) {
    const x = p.transport(false, { timeoutMs: 300 }), other = p.transport();
    let late = await held(Array.from({ length: 8 }, () => () => x.request(method, '/')));
    await delay(350);
    late.release();
    const code = method === 'GET' ? 'CsipTimeoutError' : 'CSIP_WRITE_UNKNOWN';
    assert.deepEqual(await Promise.all(late.results), Array(8).fill(code));
    await p.free(p.transport(), 'deadline ' + method);
    const y = p.transport();
    late = await held(Array.from({ length: 8 }, () => () => y.request(method, '/')));
    y.close();
    late.release();
    await Promise.all(late.results);
    await p.free(other, 'close ' + method);
    // The answers have been read and Node's parser is working on them.
    for (const end of ['close', 'stop']) {
      const z = p.transport();
      const { stdout } = supervisor.child;
      const seen = new Promise(resolve => stdout.once('data', () => setImmediate(resolve)));
      const results = Array.from({ length: 8 }, () => settled(z.request(method, '/')));
      await seen;
      if (end === 'close') z.close(); else stopCsipHelper();
      await Promise.all(results);
      await idle();
      await startCsipHelper();
      await p.free(other, end + ' while reading ' + method);
    }
  }
});

test('an answer that Node cannot finish gives the place back', async t => {
  const head = 'HTTP/1.1 200 OK\r\n';
  const raw = { '/101': 'HTTP/1.1 101 X\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n', '/100': 'HTTP/1.1 100 Continue\r\n\r\n',
    '/1xx': 'HTTP/1.1 103 Hints\r\n\r\n'.repeat(3), '/short': head + 'Content-Length: 9\r\n\r\nok',
    '/chunk': head + 'Transfer-Encoding: chunked\r\n\r\n2\r\nok\r\n', '/none': '', '/head': head, '/bad': head + 'a : b\r\nContent-Length: 2\r\n\r\nok' };
  const p = await setup(t, req => req.url in raw && req.socket.end(raw[req.url]));
  const x = p.transport(false, { timeoutMs: 500, circuitBreaker: { failureThreshold: 1000 } });
  const original = pid();
  for (const path of Object.keys(raw)) {
    for (const result of await Promise.all(Array.from({ length: 9 }, (_, i) => settled(x.request(methods[i % 3], path))))) {
      assert.notEqual(result, 'ok', path);
    }
    await p.free(x, path);
  }
  // A parser that never says anything, and one that throws
  const http = process.getBuiltinModule('http'), { request } = http;
  const { answer } = await import('/tmp/package/dist/tls-helper/protocol.js');
  for (const [label, stub] of [['silent', () => Object.assign(new EventEmitter(), { end() {} })], ['throws', () => { throw new Error('no'); }]]) {
    http.request = stub;
    syncBuiltinESMExports();
    try {
      if (label === 'throws') await assert.rejects(answer('GET', {}), /no/);
      const results = await Promise.race([Promise.all(Array.from({ length: 9 }, (_, i) => settled(x.request(methods[i % 3], '/')))),
        delay(3000, undefined, { ref: false })]);
      assert(results, label + ' never ended');
      assert.deepEqual(new Set(results), new Set([label === 'silent' ? 'CsipTimeoutError' : 'CsipRetryableServerError', 'CSIP_WRITE_UNKNOWN']));
    } finally { http.request = request; syncBuiltinESMExports(); }
    await p.free(x, label);
  }
  assert.equal(pid(), original);
});

test('listeners of the host that throw do not take a place', () => {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const { stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'throwing'],
    { env, encoding: 'utf8', timeout: 10_000 });
  assert.match(stdout, /PLACES FREE, thrown [1-9]/, stdout + stderr);
});
