export type CsipTransportEnvironment = 'deployed' | 'local-test';

export interface CsipTlsMaterial {
  /** PEM client certificate followed by any issuing intermediates. */
  certificate: Uint8Array;
  privateKey: Uint8Array;
  /** Custom server trust for local-test fixtures or an explicit serverTrust policy. */
  certificateAuthorities?: Uint8Array[];
}

export interface CsipConnectionServerTrust {
  /** HTTPS URL whose normalized origin must match the connection origin. */
  origin: string;
  kind: 'connection-ca';
}

export interface CsipCircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
}

export type DnsResolver = (hostname: string) => Promise<string[]>;

export interface CsipTransportOptions {
  baseUrl: string;
  environment: CsipTransportEnvironment;
  tls?: CsipTlsMaterial;
  serverTrust?: CsipConnectionServerTrust;
  timeoutMs?: number;
  maxResponseBytes?: number;
  resolveDns?: DnsResolver;
  circuitBreaker?: CsipCircuitBreakerOptions;
}

export interface CsipResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}

export interface CsipRequestOptions {
  noRedirect?: boolean;
  beforeSend?: () => void;
  signal?: AbortSignal;
  body?: string;
  headers?: Readonly<Record<string, string>>;
}

export interface CsipTransport {
  readonly origin: string;
  readonly timeoutMs?: number;
  /** Canonical lowercase aggregator LFDI derived from the client TLS certificate, when configured. */
  readonly aggregatorLfdi?: string;
  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', href: string, options?: CsipRequestOptions): Promise<CsipResponse>;
  get(href: string): Promise<CsipResponse>;
  post(href: string, body: string, signal?: AbortSignal): Promise<CsipResponse>;
  put(href: string, body: string, signal?: AbortSignal): Promise<CsipResponse>;
  close(): void;
}

export type CsipErrorKind =
  | 'authentication'
  | 'authorization'
  | 'protocol'
  | 'timeout'
  | 'server';

export class CsipError extends Error {
  /** Whether the failed request may have been sent. Set by the transport of the TLS helper only. */
  declare sent?: boolean;
  constructor(
    message: string,
    readonly kind: CsipErrorKind,
    readonly retryable: boolean,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'CsipError';
  }
}

export class CsipConfigurationError extends CsipError {
  constructor(message: string) {
    super(message, 'protocol', false);
    this.name = 'CsipConfigurationError';
  }
}

export class CsipAuthenticationError extends CsipError {
  constructor(message: string, cause?: unknown) {
    super(message, 'authentication', false, cause);
    this.name = 'CsipAuthenticationError';
  }
}

export class CsipAuthorizationError extends CsipError {
  constructor(
    readonly method: string,
    readonly href: string,
    readonly status: number,
    readonly responseBody: string,
    readonly responseContentType?: string,
  ) {
    super(`${method} ${href} was not authorized (${status})`, 'authorization', false);
    this.name = 'CsipAuthorizationError';
  }
}

export class CsipProtocolError extends CsipError {
  constructor(
    message: string,
    readonly status?: number,
    readonly responseBody?: string,
    readonly responseContentType?: string,
  ) {
    super(message, 'protocol', false);
    this.name = 'CsipProtocolError';
  }
}

export class CsipTimeoutError extends CsipError {
  constructor(
    readonly method: string,
    readonly href: string,
    readonly timeoutMs: number,
    readonly status?: number,
    readonly responseBody?: string,
    readonly responseContentType?: string,
  ) {
    super(`${method} ${href} timed out after ${timeoutMs}ms`, 'timeout', true);
    this.name = 'CsipTimeoutError';
  }
}

export class CsipCircuitOpenError extends CsipError {
  constructor(readonly retryAfterMs: number) {
    super(`CSIP connection circuit is open; retry after ${retryAfterMs}ms`, 'server', true);
    this.name = 'CsipCircuitOpenError';
  }
}

export class CsipResponseTooLargeError extends CsipProtocolError {
  constructor(
    readonly method: string,
    readonly href: string,
    readonly maxBytes: number,
  ) {
    super(`${method} ${href} response exceeded ${maxBytes} bytes`);
    this.name = 'CsipResponseTooLargeError';
  }
}

export class CsipRetryableServerError extends CsipError {
  constructor(
    readonly method: string,
    readonly href: string,
    readonly status: number,
    readonly responseBody: string,
    cause?: unknown,
    readonly responseContentType?: string,
  ) {
    super(
      status > 0
        ? `${method} ${href} failed with retryable status ${status}`
        : `${method} ${href} failed before a response was received`,
      'server',
      true,
      cause,
    );
    this.name = 'CsipRetryableServerError';
  }
}
