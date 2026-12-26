import assert from 'node:assert/strict';
import { connect, createServer as tcp } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:tls';
import { startCsipHelper, csipHelperStatus, stopCsipHelper } from '/tmp/package/dist/tls-helper/index.js';
import { listen, peer, server } from './fixtures.mjs';

// Bytes behind an answer never reach the next one, wherever they wait.
await startCsipHelper();
after(stopCsipHelper);
const plain = text => 'HTTP/1.1 200 OK\r\nContent-Length: ' + text.length + '\r\n\r\n' + text;
const answers = {
  length: ['HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n', 'ok'],
  chunked: ['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', '2\r\nok\r\n0\r\n\r\n'],
  trailer: ['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', '2\r\nok\r\n0\r\nA: b\r\n\r\n'],
  204: ['HTTP/1.1 204 No Content\r\n\r\n', ''], 304: ['HTTP/1.1 304 Not Modified\r\nETag: a\r\n\r\n', ''],
  empty: ['HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n', ''],
};
const unasked = plain('UNASKED');
const extras = { nothing: '', 'second answer': unasked, 'half an answer': unasked.slice(0, 20), CRLF: '\r\n', 'longer body': 'xx' };
// Each element is one TLS record.
const layouts = {
  'body with extra': (head, body, extra) => [head, body + extra],
  'extra alone': (head, body, extra) => [head, body, extra],
  'one record': (head, body, extra) => [head + body + extra],
  'extra behind one record': (head, body, extra) => [head + body, extra],
  'extra cut': (head, body, extra) => [head + body, extra],
};

for (const version of ['TLSv1.2', 'TLSv1.3']) test('extra bytes behind an answer, ' + version, async t => {
  const used = new Map(), expected = new Map(), miscounted = [];
  let connections = 0;
  const service = createServer({ key: server.key, cert: server.cert, minVersion: version, maxVersion: version }, socket => {
    const number = ++connections;
    socket.setNoDelay().on('error', () => {}).on('data', async data => {
      const path = decodeURIComponent(String(data).split(' ')[1].slice(1));
      const [which, framing, extra, layout] = path.split(':');
      used.set(path, number);
      if (which !== 'first') return socket.write(plain('answer to next'));
      const records = layouts[layout](...answers[framing], extras[extra]).filter(Boolean);
      expected.set(socket.remotePort, { path, count: records.length, cut: layout === 'extra cut' && extras[extra] });
      // One after the other, because Node joins writes of the same turn into one record.
      for (const record of records) await new Promise(done => socket.write(record, done));
    });
  });
  const inner = await listen(service);
  // Joins what the server writes into one write, so that all of it has arrived when the answer ends.
  // For a cut record the last ten bytes come later.
  const relay = tcp(client => {
    const upstream = connect(inner, '127.0.0.1');
    let waiting = [];
    upstream.on('data', data => {
      if (waiting.push(data) > 1) return;
      const collect = () => {
        const all = Buffer.concat(waiting), answer = expected.get(upstream.localPort);
        let count = 0, at = 0;
        for (; at + 5 <= all.length; at += 5 + all.readUInt16BE(at + 3)) count++;
        // On a busy computer the last record can take longer.
        if (at !== all.length || count < answer?.count) return void setTimeout(collect, 8);
        const cut = answer?.cut ? all.length - 10 : all.length;
        if (answer && answer.count !== count) miscounted.push(answer.path + ' ' + count);
        expected.delete(upstream.localPort);
        waiting = [];
        client.write(all.subarray(0, cut));
        if (cut < all.length) setTimeout(() => client.write(all.subarray(cut)), 200);
      };
      setTimeout(collect, 8);
    });
    client.on('data', data => upstream.write(data));
    for (const [a, b] of [[client, upstream], [upstream, client]]) a.on('error', () => {}).on('close', () => b.destroy());
  });
  const port = await listen(relay);
  t.after(() => { relay.close(); service.close(); });
  const base = await peer(t);
  const baseUrl = 'https://fixture.invalid:' + port;
  const cases = Object.keys(answers).flatMap(framing => Object.keys(extras).flatMap(extra => Object.keys(layouts).flatMap(layout =>
    [0, 100, 3000].map(wait => [framing, extra, layout, wait]))));
  const wrong = [], pid = csipHelperStatus().pid;
  async function run([framing, extra, layout, wait]) {
    const name = [framing, extra, layout, wait].join(':');
    const x = base.transport(false, { baseUrl, timeoutMs: 8000, serverTrust: { kind: 'connection-ca', origin: baseUrl } });
    const get = which => x.get('/' + encodeURIComponent(which + ':' + name)).then(({ body }) => body, error => error.name);
    await get('before'); // Session tickets come with this one.
    const first = await get('first');
    if (wait) await delay(wait);
    const next = await get('next');
    const reused = used.get('first:' + name) === used.get('next:' + name);
    if (extra === 'nothing' && first !== (answers[framing][1] && 'ok')) wrong.push(name + ' gave ' + first);
    if (next !== 'answer to next') wrong.push(name + ', then ' + next);
    // Good answers keep the connection, all others end it.
    if (reused !== (extra === 'nothing')) wrong.push(name + (reused ? ', connection kept' : ', connection lost'));
    x.close();
  }
  // The long waits run beside each other, the others a few at a time.
  const long = cases.filter(([, , , wait]) => wait === 3000), short = cases.filter(([, , , wait]) => wait !== 3000);
  await Promise.all(Array.from({ length: 8 }, async () => { while (short.length) await run(short.pop()); }));
  await Promise.all(Array.from({ length: 50 }, async () => { while (long.length) await run(long.pop()); }));
  console.log(version, cases.length, 'cases,', wrong.length, 'wrong');
  assert.equal(wrong.length, 0, wrong.length + ' wrong\n' + wrong.join('\n'));
  assert.deepEqual(miscounted, [], 'other records than planned');
  assert.equal(csipHelperStatus().pid, pid);
});
