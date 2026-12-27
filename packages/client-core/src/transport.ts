import { defaultResolver, isBlocked, isLoopback, validateTls } from './endpoint.js';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { withRequestDeadline } from './request-deadline.js';
import { aggregatorLfdiFromCertificate } from './identity.js';
import {
  CsipAuthenticationError,
  CsipAuthorizationError,
  CsipCircuitOpenError,
  CsipConfigurationError,
  CsipError,
  CsipProtocolError,
  CsipResponseTooLargeError,
  CsipRetryableServerError,
  CsipTimeoutError,
  type CsipRequestOptions,
  type CsipResponse,
  type CsipTlsMaterial,
  type CsipTransport,
  type CsipTransportOptions,
} from './types.js';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD = 5;
export const DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS = 30_000;
const SEP_XML = 'application/sep+xml';

function responseHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) normalized[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return normalized;
}

function mapRequestError(
  error: unknown,
  method: string,
  href: string,
  secureTransport: boolean,
): CsipError {
  if (error instanceof CsipError) return error;
  const code = String((error as NodeJS.ErrnoException)?.code ?? '');
  const message = String((error as Error)?.message ?? error);
  if (
    code.startsWith('ERR_TLS')
    || code.startsWith('ERR_SSL')
    || code.startsWith('CERT_')
    || code.includes('CERT')
    || (secureTransport && code === 'ECONNRESET')
    || /certificate|tls alert|ssl/i.test(message)
  ) {
    return new CsipAuthenticationError(`${method} ${href} failed mutual TLS verification`, error);
  }
  return new CsipRetryableServerError(method, href, 0, '', error);
}

function buildHttpsAgent(tls: CsipTlsMaterial): https.Agent {
  const certificateAuthorities = tls.certificateAuthorities?.map((authority) => Buffer.from(authority));
  return new https.Agent({
    cert: Buffer.from(tls.certificate),
    key: Buffer.from(tls.privateKey),
    ...(certificateAuthorities ? { ca: certificateAuthorities } : {}),
    rejectUnauthorized: true,
    keepAlive: true,
  });
}

export function createCsipTransport(options: CsipTransportOptions): CsipTransport {
  let baseUrl: URL;
  try {
    baseUrl = new URL(options.baseUrl);
  } catch (error) {
    throw new CsipConfigurationError(`invalid CSIP base URL: ${String(error)}`);
  }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new CsipConfigurationError('CSIP base URL must not contain credentials, a query, or a fragment');
  }
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new CsipConfigurationError('CSIP base URL must use HTTPS');
  }
  if (options.environment === 'deployed') {
    if (baseUrl.protocol !== 'https:') {
      throw new CsipConfigurationError('deployed CSIP connections require HTTPS with mutual TLS');
    }
    if (isIP(baseUrl.hostname) !== 0) {
      throw new CsipConfigurationError('deployed CSIP endpoints must use a DNS hostname, not an IP literal');
    }
    if (baseUrl.port && baseUrl.port !== '443') {
      throw new CsipConfigurationError('deployed CSIP endpoints must use TCP 443');
    }
  }
  if (baseUrl.protocol === 'https:' || options.serverTrust !== undefined) {
    validateTls(options.tls, options.environment, baseUrl, options.serverTrust);
  }
  if (baseUrl.protocol === 'http:' && options.environment !== 'local-test') {
    throw new CsipConfigurationError('plain HTTP is permitted only for explicit local-test transports');
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const circuitFailureThreshold = options.circuitBreaker?.failureThreshold
    ?? DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD;
  const circuitResetTimeoutMs = options.circuitBreaker?.resetTimeoutMs
    ?? DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CsipConfigurationError('timeoutMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new CsipConfigurationError('maxResponseBytes must be a positive safe integer');
  }
  if (!Number.isSafeInteger(circuitFailureThreshold) || circuitFailureThreshold <= 0) {
    throw new CsipConfigurationError('circuit breaker failureThreshold must be a positive safe integer');
  }
  if (!Number.isSafeInteger(circuitResetTimeoutMs) || circuitResetTimeoutMs <= 0) {
    throw new CsipConfigurationError('circuit breaker resetTimeoutMs must be a positive safe integer');
  }

  const resolver = options.resolveDns ?? defaultResolver;
  const httpsAgent = baseUrl.protocol === 'https:' ? buildHttpsAgent(options.tls!) : undefined;
  let aggregatorLfdi: string | undefined;
  if (options.tls?.certificate && options.tls.certificate.byteLength > 0) {
    try {
      aggregatorLfdi = aggregatorLfdiFromCertificate(options.tls.certificate);
    } catch {
      // Placeholder non-X.509 bytes in unit tests leave aggregatorLfdi unset.
    }
  }
  const origin = baseUrl.origin;
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  let retryableFailures = 0;
  let circuitOpenUntil = 0;
  let halfOpenProbeInFlight = false;

  async function checkedAddress(hostname: string): Promise<{ address: string; family: 4 | 6 }> {
    let addresses: string[];
    try {
      addresses = isIP(hostname) === 0 ? await resolver(hostname) : [hostname];
    } catch (error) {
      throw new CsipRetryableServerError('DNS', hostname, 0, '', error);
    }
    if (addresses.length === 0) throw new CsipProtocolError(`DNS returned no addresses for ${hostname}`);
    for (const address of addresses) {
      const family = isIP(address);
      if (family === 0) throw new CsipProtocolError(`DNS returned an invalid address for ${hostname}`);
      if (options.environment === 'local-test') {
        if (!isLoopback(address)) {
          throw new CsipProtocolError(`local-test endpoint ${hostname} resolved outside loopback`);
        }
      } else if (isBlocked(address)) {
        throw new CsipProtocolError(`CSIP endpoint ${hostname} resolved to a non-public address`);
      }
    }
    const selected = addresses[0];
    return { address: selected, family: isIP(selected) as 4 | 6 };
  }

  function targetUrl(href: string): URL {
    let target: URL;
    try {
      target = new URL(href, `${origin}${basePath || '/'}`);
    } catch {
      throw new CsipProtocolError(`invalid CSIP resource link: ${href}`);
    }
    if (target.origin !== origin) {
      throw new CsipProtocolError(`cross-origin CSIP link is not allowed: ${target.origin}`);
    }
    if (target.username || target.password) {
      throw new CsipProtocolError('CSIP links must not contain URL credentials');
    }
    return target;
  }

  async function requestOnce(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    href: string,
    requestOptions: CsipRequestOptions,
    onResponse: () => void,
  ): Promise<CsipResponse> {
    const target = targetUrl(href);
    const resolved = await checkedAddress(target.hostname);
    requestOptions.signal?.throwIfAborted();
    requestOptions.beforeSend?.();
    const headers: Record<string, string> = {
      accept: SEP_XML,
      ...requestOptions.headers,
    };
    if (requestOptions.body !== undefined) {
      headers['content-type'] ??= SEP_XML;
      headers['content-length'] = String(Buffer.byteLength(requestOptions.body));
    }

    return new Promise<CsipResponse>((resolve, reject) => {
      const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
        if (lookupOptions.all) {
          callback(null, [{ address: resolved.address, family: resolved.family }]);
        } else {
          callback(null, resolved.address, resolved.family);
        }
      };
      const requestFn = target.protocol === 'https:' ? https.request : http.request;
      const req = requestFn(target, {
        method,
        signal: requestOptions.signal,
        headers,
        lookup,
        ...(httpsAgent ? { agent: httpsAgent } : {}),
      }, (response) => {
        if (requestOptions.signal?.aborted) return response.destroy();
        onResponse();
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        response.on('data', (chunk: Buffer) => {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > maxResponseBytes) {
            const error = new CsipResponseTooLargeError(method, target.href, maxResponseBytes);
            reject(error);
            response.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const status = response.statusCode ?? 0;
          const headersOut = responseHeaders(response.headers);
          if (requestOptions.noRedirect && (response.headersDistinct.location?.length ?? 0) > 1) delete headersOut.location;
          const contentType = headersOut['content-type'];
          if (status >= 300 && status < 400 && status !== 304) {
            reject(new CsipProtocolError(
              `redirects are not allowed for CSIP requests${headersOut.location ? `: ${headersOut.location}` : ''}`,
              status,
              body,
              contentType,
            ));
          } else if (status === 401 || status === 403) {
            reject(new CsipAuthorizationError(method, target.href, status, body, contentType));
          } else if (status === 408) {
            reject(new CsipTimeoutError(method, target.href, timeoutMs, status, body, contentType));
          } else if (status === 429 || status >= 500) {
            reject(new CsipRetryableServerError(method, target.href, status, body, undefined, contentType));
          } else if (status >= 400) {
            reject(new CsipProtocolError(`${method} ${target.href} failed with status ${status}`, status, body, contentType));
          } else {
            resolve({ status, headers: headersOut, body });
          }
        });
        response.on('error', (error) => reject(
          mapRequestError(error, method, target.href, target.protocol === 'https:'),
        ));
      });
      req.on('error', (error) => reject(
        mapRequestError(error, method, target.href, target.protocol === 'https:'),
      ));
      if (requestOptions.body !== undefined) req.write(requestOptions.body);
      req.end();
    });
  }

  async function request(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    href: string,
    requestOptions: CsipRequestOptions = {},
  ): Promise<CsipResponse> {
    const now = Date.now();
    if (circuitOpenUntil > now) {
      throw new CsipCircuitOpenError(circuitOpenUntil - now);
    }
    const isHalfOpenProbe = circuitOpenUntil !== 0;
    if (isHalfOpenProbe && halfOpenProbeInFlight) {
      throw new CsipCircuitOpenError(0);
    }
    if (isHalfOpenProbe) halfOpenProbeInFlight = true;
    let answered = false;
    try {
      return await withRequestDeadline(method, href, timeoutMs, signal =>
        requestOnce(method, href, { ...requestOptions, signal }, () => {
          answered = true;
          retryableFailures = 0;
          circuitOpenUntil = 0;
        }), requestOptions.signal);
    } catch (error) {
      if (!answered && (error instanceof CsipAuthenticationError || error instanceof CsipTimeoutError
        || error instanceof CsipRetryableServerError)) {
        retryableFailures += 1;
        if (retryableFailures >= circuitFailureThreshold) {
          circuitOpenUntil = Date.now() + circuitResetTimeoutMs;
        }
      }
      throw error;
    } finally {
      if (isHalfOpenProbe) halfOpenProbeInFlight = false;
    }
  }

  return {
    origin, timeoutMs,
    ...(aggregatorLfdi !== undefined ? { aggregatorLfdi } : {}),
    request,
    get: (href) => request('GET', href),
    post: (href, body, signal) => request('POST', href, { body, signal }),
    put: (href, body, signal) => request('PUT', href, { body, signal }),
    close: () => httpsAgent?.destroy(),
  };
}
