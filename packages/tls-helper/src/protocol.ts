import { request } from 'node:http';
import { Duplex } from 'node:stream';
import { CsipConfigurationError, CsipTimeoutError } from '../../client-core/src/types.js';

export const MAX_FRAME = 8 << 20;
const HEADER_LIMIT = 64 << 10;
// Largest answer with its framing, as in helper.c, and the fields before it
const REPLY_LIMIT = 2 * MAX_FRAME + HEADER_LIMIT;
export const READY = 'CSIP/3 curl/8.24.0 GnuTLS/3.8.14 OpenSSL/3.5.10';
export const methods = ['GET', 'PUT', 'POST', 'DELETE'] as const;
export type Method = typeof methods[number];

export interface Exchange {
  lane: number;
  method: Method;
  ieee: boolean;
  deadline: number;
  timeoutMs: number;
  limit: number;
  url: URL;
  address: string;
  certificate: Buffer;
  key: Buffer;
  roots: Buffer;
  headers: string[];
  body: string;
  /** Set when the request goes to the helper. From then on it may reach the server. */
  track: { sent: boolean };
}

export function words(...values: number[]): Buffer {
  const result = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => result.writeUInt32BE(value, i * 4));
  return result;
}

export function encode(id: number, x: Exchange): Buffer {
  const ms = Math.ceil(x.deadline - performance.now());
  if (ms < 1) throw new CsipTimeoutError(x.method, x.url.href, x.timeoutMs);
  const fields = [words(0, id, methods.indexOf(x.method), ms, x.limit, x.lane, +x.ieee, +(x.url.port || 443))];
  function field(data: Buffer | string, limit: number) {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    if (!bytes.length || bytes.length > limit || bytes.includes(0)) throw new CsipConfigurationError('Invalid helper field');
    fields.push(bytes, Buffer.alloc(1));
  }
  field(x.address, 46);
  field(x.certificate, 1 << 20);
  field(x.key, 1 << 20);
  field(x.roots, 2 << 20);
  // The helper reuses a connection only for the same bytes from the transport number up to here.
  field(x.url.href, HEADER_LIMIT);
  fields.push(words(x.headers.length));
  let remaining = HEADER_LIMIT;
  for (const line of x.headers) {
    field(line, remaining);
    remaining -= Buffer.byteLength(line);
  }
  const length = fields.reduce((total, b) => total + b.length, Buffer.byteLength(x.body));
  if (x.headers.length > 128 || length > MAX_FRAME + 4) throw new CsipConfigurationError('Request exceeds helper limits');
  fields[0].writeUInt32BE(length - 4);
  return Buffer.concat([...fields, Buffer.from(x.body)]);
}

// Allocate once per frame, including when a length word spans several reads.
export class Reader {
  private current = Buffer.alloc(4);
  private used = 0;
  private prefix = true;
  push(chunk: Buffer, consume: (frame: Buffer) => void) {
    while (chunk.length) {
      const n = chunk.copy(this.current, this.used);
      chunk = chunk.subarray(n);
      this.used += n;
      if (this.used !== this.current.length) continue;
      this.used = 0;
      if (this.prefix) {
        const size = this.current.readUInt32BE();
        if (!size || size > REPLY_LIMIT + 256) throw new Error('Invalid frame length');
        this.current = Buffer.allocUnsafe(size);
      } else {
        consume(this.current);
        this.current = Buffer.alloc(4);
      }
      this.prefix = !this.prefix;
    }
  }
}

const reasons = ['ok', 'address', 'session', 'certificate', 'critical EKU', 'name constraints',
  'policy mappings', 'header limit', 'body limit'];

// Only the framing and the helper's own values are checked here. A failure ends
// the helper, so nothing that a server chose may decide it.
export function decode(frame: Buffer) {
  const [id, code, verify, status, reason, sent, alert, v, s] =
    Array.from({ length: 9 }, (_, i) => frame.readUInt32BE(i * 4));
  const end = 36 + v + s;
  if (!id || sent > 1 || reason >= reasons.length || v > 23 || s > 127 ||
      end > frame.length || frame.length - end > REPLY_LIMIT ||
      (!code && (!sent || !v || !s || reason))) throw new Error('Invalid reply');
  return { id, code, verify, reason: reasons[reason], sent: !!sent, alert, status, raw: frame.subarray(end),
    tls: { version: frame.toString('ascii', 36, 36 + v), suite: frame.toString('ascii', 36 + v, end) } };
}
export type Reply = ReturnType<typeof decode>;

/** Node's HTTP parser reads the received bytes, so it accepts the same answers as in the default transport. */
export function answer(method: Method, reply: Reply, strict = false) {
  return new Promise<{ status: number; headers: Record<string, string>; body: string; tls: Reply['tls'] }>((resolve, reject) => {
    let at = 0;
    // In pieces like those of a socket, so that a large answer does not hold up the host.
    const read = () => setImmediate(() => {
      const piece = reply.raw.subarray(at, at += 1 << 16);
      socket.push(piece.length ? piece : null);
    });
    const socket: Duplex = new Duplex({ read, write(_chunk, _encoding, done) { done(); } });
    let started = false;
    const parsed = request({ method, createConnection: () => socket }, response => {
      started = true;
      // Copied together, because a server can send millions of small chunks.
      const body = Buffer.allocUnsafe(reply.raw.length);
      let used = 0;
      response.on('data', chunk => { used += chunk.copy(body, used); }).on('error', reject).on('end', () => {
        const status = response.statusCode!;
        if (status !== reply.status || status < 200 || status > 599) return reject(new Error('Unusable HTTP status'));
        const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) =>
          [name, Array.isArray(value) ? value.join(', ') : value!]));
        if (strict && (response.headersDistinct.location?.length ?? 0) > 1) delete headers.location;
        resolve({ status, headers, body: body.toString('utf8', 0, used), tls: reply.tls });
      });
    });
    parsed.on('error', reject).on('close', () => { if (!started) reject(new Error('No HTTP answer')); });
    parsed.end();
  });
}
