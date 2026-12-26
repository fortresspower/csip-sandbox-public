import { createPrivateKey, X509Certificate } from 'node:crypto';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { isIP } from 'node:net';
import { createSecureContext, getCACertificates } from 'node:tls';
import { defaultResolver, isBlocked, isLoopback, validateTls } from '../../client-core/src/endpoint.js';
import { aggregatorLfdiFromCertificate } from '../../client-core/src/identity.js';
import {
  CsipAuthenticationError, CsipAuthorizationError, CsipCircuitOpenError, CsipConfigurationError,
  CsipError, CsipProtocolError, CsipResponseTooLargeError, CsipRetryableServerError, CsipTimeoutError,
  type CsipRequestOptions, type CsipResponse, type CsipTransport, type CsipTransportOptions,
} from '../../client-core/src/types.js';
import { answer, MAX_FRAME, methods, type Reply } from './protocol.js';
import { CsipWriteUnknownError, supervisor } from './supervisor.js';

export { startCsipHelper, stopCsipHelper, csipHelperStatus, CsipNativeUnavailableError,
  CsipWriteUnknownError } from './supervisor.js';
type Method = Parameters<CsipTransport['request']>[0];

// Callers that add their own limit wait this much longer, so that the result
// of this transport reaches them first. It alone knows if a write was sent.
const SETTLE_MS = 1000;

export interface NativeResponse extends CsipResponse {
  readonly tls: { version: string; suite: string };
}

export interface NativeOptions extends Omit<CsipTransportOptions, 'serverTrust'> {
  serverTrust?: { kind: 'connection-ca' | 'public-pki'; origin: string; ieee2030_5?: boolean };
}

export interface NativeTransport extends CsipTransport {
  /** Announced limit for callers: the configured one plus room for the transport's own result. */
  readonly timeoutMs: number;
  readonly ieee2030_5: boolean;
  exchange(method: Method, href: string, options?: CsipRequestOptions): Promise<NativeResponse>;
  request(method: Method, href: string, options?: CsipRequestOptions): Promise<NativeResponse>;
  get(href: string): Promise<NativeResponse>;
  put(href: string, body: string, signal?: AbortSignal): Promise<NativeResponse>;
  post(href: string, body: string, signal?: AbortSignal): Promise<NativeResponse>;
}

export class CsipTlsError extends CsipAuthenticationError {
  readonly code = 'CSIP_TLS_FAILED';
  constructor(readonly curlCode: number, readonly verify: number, readonly reason: string,
    readonly ieee2030_5: boolean,
    /** Number of the TLS alert with which the server refused the client certificate, for example 48 for an unknown CA. */
    readonly alert?: number) {
    super(alert ? 'Server refused the client certificate (TLS alert ' + alert + ')'
      : reason === 'ok' ? 'TLS negotiation or verification failed' +
      (curlCode === 35 && !ieee2030_5 ? ' (CCM_8 is disabled by policy)' : '')
      : 'TLS policy rejected the peer (' + reason + ')');
    this.name = 'CsipTlsError';
  }
}

function checkedUrl(value: string, base?: URL): URL {
  let url;
  try { url = new URL(value, base); }
  catch { throw new CsipProtocolError('Invalid CSIP URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || (base && url.origin !== base.origin)) {
    throw new CsipProtocolError('Expected a same-origin HTTPS URL without credentials');
  }
  // curl takes no other names. A leading dot would match any subdomain in OpenSSL.
  if (!/^(?:\[.+\]|(?!\.)[\w~.-]+)$/.test(url.hostname) || url.hostname.endsWith('..')) {
    throw new CsipProtocolError('Unsupported host name');
  }
  return url;
}

function requestHeaders(options: CsipRequestOptions) {
  const headers = new Map([['accept', 'application/sep+xml']]);
  if (options.body !== undefined) headers.set('content-type', 'application/sep+xml');
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    try { validateHeaderName(name); validateHeaderValue(name, value); }
    catch { throw new CsipProtocolError('Invalid HTTP header'); }
    if (/^(host|content-length|transfer-encoding|connection|expect|upgrade|trailer|te|proxy-.*)$/i.test(name) ||
        typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) {
      throw new CsipProtocolError('Disallowed HTTP header');
    }
    headers.set(name.toLowerCase(), value);
  }
  return Array.from(headers, ([k, v]) => v ? k + ': ' + v : k + ';');
}

function positive(value: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new CsipConfigurationError('Invalid transport limit');
  }
  return value;
}

// Starts nothing after an abort, and always handles the rejection of what it started.
async function interruptible<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const pending = start();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([pending, cancelled]); }
  finally { signal.removeEventListener('abort', abort!); }
}

// Bad, unsupported, revoked, expired, unknown, unknown CA, access denied, required
const certificateAlerts = [42, 43, 44, 45, 46, 48, 49, 116];

function failure(reply: Reply, method: Method, href: string, timeout: number, limit: number, ieee: boolean) {
  const { reason, code, verify, sent } = reply;
  if (reason === 'body limit') return new CsipResponseTooLargeError(method, href, limit);
  const refused = certificateAlerts.includes(reply.alert) ? new CsipTlsError(code, verify, reason, ieee, reply.alert) : undefined;
  if (sent && method !== 'GET') return new CsipWriteUnknownError(refused ?? { curlCode: code });
  if (refused) return refused;
  if (reason === 'header limit') return new CsipProtocolError('Response headers too large');
  if (code === 28) return new CsipTimeoutError(method, href, timeout);
  if (code === 3) return new CsipProtocolError('Unsupported host name');
  if (reason === 'address') return new CsipProtocolError('Unexpected peer address');
  if (reason !== 'ok' || verify || [35, 51, 58, 59, 60, 77, 80, 83, 90, 91, 98].includes(code)) {
    return new CsipTlsError(code, verify, reason, ieee);
  }
  return new CsipRetryableServerError(method, href, 0, '', { curlCode: code });
}

function checkStatus(method: Method, href: string, timeout: number, response: NativeResponse) {
  const { status, body, headers } = response;
  const type = headers['content-type'];
  if (status === 401 || status === 403) throw new CsipAuthorizationError(method, href, status, body, type);
  if (status === 408) throw new CsipTimeoutError(method, href, timeout, status, body, type);
  if (status === 429 || status >= 500) throw new CsipRetryableServerError(method, href, status, body, undefined, type);
  if (status >= 400) throw new CsipProtocolError('CSIP request failed', status, body, type);
  return response;
}

export function createCsipTransport(options: NativeOptions): NativeTransport {
  const { environment, serverTrust, tls, resolveDns } = options;
  const local = environment === 'local-test';
  let base: URL;
  try {
    base = checkedUrl(options.baseUrl);
    if (base.search || base.hash || base.port === '0' || (!local && (environment !== 'deployed' ||
        isIP(base.hostname.replace(/^\[|\]$/g, ''))))) throw new Error();
    if (serverTrust) {
      if (checkedUrl(serverTrust.origin).origin !== base.origin ||
          !['connection-ca', 'public-pki'].includes(serverTrust.kind) ||
          (Object.hasOwn(serverTrust, 'ieee2030_5') && !['boolean', 'undefined'].includes(typeof serverTrust.ieee2030_5)) ||
          (serverTrust.kind === 'public-pki' && tls?.certificateAuthorities)) throw new Error();
    }
  } catch { throw new CsipConfigurationError('Invalid HTTPS endpoint or trust policy'); }
  validateTls(tls, environment, base, serverTrust?.kind === 'connection-ca'
    ? { kind: 'connection-ca', origin: serverTrust.origin } : undefined);
  const ieee = !!serverTrust && Object.hasOwn(serverTrust, 'ieee2030_5') && serverTrust.ieee2030_5 === true;
  const timeoutMs = positive(options.timeoutMs ?? 30_000, 0x7fffffff - SETTLE_MS);
  const limit = positive(options.maxResponseBytes ?? 1024 * 1024, MAX_FRAME);
  const threshold = positive(options.circuitBreaker?.failureThreshold ?? 5);
  const reset = positive(options.circuitBreaker?.resetTimeoutMs ?? 30_000);
  const roots = Buffer.from((tls.certificateAuthorities?.map(b => Buffer.from(b).toString())
    ?? getCACertificates('default')).join('\n'));
  const certificate = Buffer.from(tls.certificate);
  const key = Buffer.from(tls.privateKey);
  let leaf: X509Certificate;
  let aggregatorLfdi: string;
  try {
    leaf = new X509Certificate(certificate);
    if (!leaf.checkPrivateKey(createPrivateKey(key))) throw new Error();
    // Node's defaults decide which client keys and chains are strong enough.
    createSecureContext({ cert: certificate, key });
    aggregatorLfdi = aggregatorLfdiFromCertificate(certificate);
  } catch {
    key.fill(0);
    throw new CsipConfigurationError('Invalid or weak client certificate chain, or mismatched private key');
  }
  const closed = new AbortController();
  const lane = supervisor.lane();
  base.pathname = base.pathname.replace(/\/+$/, '');
  let failures = 0, until = 0, probing = false;

  async function address(signal: AbortSignal) {
    const host = base.hostname.replace(/^\[|\]$/g, '');
    let answers: string[];
    try {
      answers = isIP(host) && !resolveDns ? [host] : await interruptible(() => (resolveDns ?? defaultResolver)(host), signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CsipError) throw error;
      throw new CsipRetryableServerError('DNS', host, 0, '', error);
    }
    if (!answers.length || answers.some(ip => !isIP(ip) || ip.includes('%') ||
        (local ? !isLoopback(ip) : isBlocked(ip)) || (isIP(host) && host !== ip))) {
      throw new CsipProtocolError('DNS returned an invalid or prohibited address');
    }
    return answers[0];
  }

  async function send(method: Method, href: string, opts: CsipRequestOptions, track: { sent: boolean }): Promise<NativeResponse> {
    if (!methods.includes(method)) throw new CsipProtocolError('Unsupported method');
    const now = performance.now();
    if (until > now || (until && probing)) throw new CsipCircuitOpenError(Math.max(0, until - now));
    const probe = until !== 0;
    if (probe) probing = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, closed.signal, ...(opts.signal ? [opts.signal] : [])]);
    const timer = setTimeout(() => controller.abort(new CsipTimeoutError(method, href, timeoutMs)), timeoutMs);
    try {
      signal.throwIfAborted();
      let url = checkedUrl(href, base);
      const headers = requestHeaders(opts);
      const body = opts.body ?? '';
      const seen = new Set<string>();
      await interruptible(() => supervisor.start(), signal);
      for (;;) {
        url.hash = '';
        if (seen.has(url.href) || seen.size > 3) throw new CsipProtocolError('CSIP redirect loop or hop limit');
        seen.add(url.href);
        const pin = await address(signal);
        if (Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) {
          throw new CsipAuthenticationError('Client certificate is outside its validity period');
        }
        if (performance.now() >= now + timeoutMs) throw new CsipTimeoutError(method, href, timeoutMs);
        opts.beforeSend?.();
        const earlier = track.sent;
        const reply = await supervisor.send(lane, { method, url, address: pin, ieee, headers, body, key, certificate,
          roots, deadline: now + timeoutMs, timeoutMs, limit, track }, signal);
        track.sent = earlier || reply.sent;
        if (reply.code) throw failure(reply, method, url.href, timeoutMs, limit, ieee);
        // The deadline, a cancel and close also end the reading, so that the place is always given back.
        const response = await interruptible(() => answer(method, reply, opts.noRedirect), signal).then(good => {
          reply.settle(true);
          return good;
        }, cause => {
          reply.settle(false);
          if (method !== 'GET') throw new CsipWriteUnknownError(cause);
          signal.throwIfAborted();
          throw new CsipRetryableServerError(method, url.href, 0, '', cause);
        });
        until = failures = 0;
        const { status, headers: received, body: result } = response;
        if (status < 300 || status >= 400 || status === 304) return response;
        if (opts.noRedirect || method !== 'GET' || ![301, 302].includes(status) || !received.location) {
          throw new CsipProtocolError('Redirect refused', status, result, received['content-type']);
        }
        url = checkedUrl(received.location, url);
      }
    } catch (error) {
      if ((error instanceof CsipAuthenticationError || error instanceof CsipTimeoutError ||
          error instanceof CsipRetryableServerError) && ++failures >= threshold) until = performance.now() + reset;
      throw error;
    } finally {
      clearTimeout(timer);
      if (probe) probing = false;
    }
  }

  // Notes on each error of this library if the request may have been sent. The reason of a cancel belongs to the caller.
  async function run(typed: boolean, method: Method, href: string, opts: CsipRequestOptions = {}) {
    const track = { sent: false };
    try {
      const response = await send(method, href, opts, track);
      return typed ? checkStatus(method, href, timeoutMs, response) : response;
    } catch (error) {
      if (error instanceof CsipError && error !== opts.signal?.reason) error.sent = track.sent;
      throw error;
    }
  }
  const exchange: NativeTransport['exchange'] = (...args) => run(false, ...args);
  const request: NativeTransport['request'] = (...args) => run(true, ...args);
  return {
    origin: base.origin, timeoutMs: timeoutMs + SETTLE_MS, ieee2030_5: ieee, aggregatorLfdi,
    exchange, request, get: href => request('GET', href),
    put: (href, body, signal) => request('PUT', href, { body, signal }),
    post: (href, body, signal) => request('POST', href, { body, signal }),
    close() { closed.abort(); supervisor.close(lane); key.fill(0); },
  };
}
