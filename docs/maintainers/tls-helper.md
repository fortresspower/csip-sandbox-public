# Optional CSIP TLS helper

Use the verified release on Node 24 Alpine. Keep the tarball and the resulting
image pinned together. The ordinary package entry point never starts the helper.
Build the Dockerfile in the extracted `package/native` directory. Its final stage
contains the runtime libraries and `/opt/csip`, including redistribution notices.
Use that stage as the base for the application or provide the same dependencies
and directory. Keep procfs available, use a dedicated unprivileged UID, disable
core dumps and avoid unprotected swap. The helper needs Linux sealed memfds.

## Server and client certificates

The helper checks the server during the handshake, before the client certificate
leaves, and again before HTTP. OpenSSL builds and checks the path with the same
settings as Node, so ordinary connections accept the same paths and names as the
default transport. Only self-signed certificates of the bundle end a path. Its other
certificates can complete the chain but never replace the root. Dates, strength,
the host name and the server authentication purpose apply to the whole path.
The IEEE 2030.5 rules apply to each intermediate of the path in use, whether
the server sent it or the bundle holds it. An unused certificate decides nothing.
A refusal is a `CsipTlsError`. Its `verify` holds the OpenSSL verification code.
GnuTLS refuses an RSA server certificate whose key usage allows only `keyEncipherment`,
which Node accepts. OpenSSL refuses a host name with an underscore behind a wildcard
certificate (`verify` 62), which Node's own name comparison accepts.

Node's secure context decides at construction whether the client key and chain
are strong enough. Supply the client chain with its intermediates. Unlike Node,
the helper does not complete a client chain from the server trust bundle.

The helper marks itself as not dumpable. The kernel then writes no core dump of it,
and other processes of the same user cannot read its memory, environment or open
files. It wipes its own buffer with the key after use. A kept connection
holds the key in its sealed memory file until it ends. GnuTLS does not wipe the
text copy that it makes while decoding the PEM key, so parts of the key can stay in
the memory of the helper until it is reused. A privileged process can read them.

## Using the transport

Import the installed core package with `/tls-helper` appended to its name.
Use the main thread. Host names consist of letters, digits, `-`, `_`, `~` and dots
without a dot at the start. Others are refused at construction.
Call `await startCsipHelper()` once before loading secrets.
The five-second startup check verifies the protocol, backend, versions, both
ordered suite lists, sealed file support and room for 640 open files. The helper raises
its own limit up to the hard limit of the process and does not start when that is lower.
A missing or damaged helper file gives the same result. Treat `CSIP_NATIVE_UNAVAILABLE` as
a CSIP outage. Monitor process warnings and `csipHelperStatus().state`.
Keep unrelated work running. A later request can start a new helper after backoff.
At shutdown close each transport and call `stopCsipHelper()` once.

Pass the same options to this entry's `createCsipTransport`. Supply an approved
HTTPS base URL and the PEM client chain and key. The host remains responsible for
binding identity and trust to the connection before construction. Recreate the
transport on rotation. Its `aggregatorLfdi` identifies the leaf. Use `resolveDns`
for host address checks and return all checked addresses. Each GET redirect
repeats this step. Only the first address is used. Local fixtures must be loopback.

For public trust omit `serverTrust` or use `{ kind: 'public-pki', origin }`.
The transport snapshots Node's effective default roots. For custom roots supply
`{ kind: 'connection-ca', origin }` and `tls.certificateAuthorities`.
Only an own property `serverTrust.ieee2030_5: true` appends ECDHE-ECDSA AES128
CCM_8 and checks intermediates for critical EKU, name constraints and policy
mappings.
Read `transport.ieee2030_5` for the effective setting. GnuTLS lacks the ten
ARIA-GCM suites in the pinned Node offer. An ARIA-only peer cannot connect.
A TLS negotiation error alone cannot identify the remote cause.
When the server refuses the client certificate with a TLS alert, `CsipTlsError.alert`
holds its number: 42 bad, 43 unsupported, 44 revoked, 45 expired, 46 unknown,
48 unknown CA, 49 access denied or 116 required. With TLS 1.3 the alert comes after the
handshake, so a write may have been sent. It then fails with `CsipWriteUnknownError`, and
its `cause` is the `CsipTlsError`. A server can also close without an alert or send another
one, so a missing number says nothing about the certificate.

Use `exchange(method, href, options)` for preflight with raw HTTP status, or
`request` and the usual convenience methods for typed HTTP errors. Both apply
the same address, TLS, size and redirect checks. Read `response.tls.version`
and `response.tls.suite`. Reconcile any `CSIP_WRITE_UNKNOWN` against the peer
before another write. The transport never retries it. An HTTP answer to a write,
also 500, 502 or 504, has the same meaning and error type as with the Node transport.

Node's HTTP parser reads the received bytes. An answer that it refuses, or one with
a status outside 200 to 599, fails only its own request. For a write the result is
then unknown. `transport.timeoutMs` announces one second more than the configured
limit, so that a caller with its own limit still receives the transport's result.
A write that fails with `CSIP_NATIVE_UNAVAILABLE` never reached the helper. Each error of
this library from `exchange` and `request` has the field `sent`: false when no part of the
request can have left, true when it may have been sent. After redirects it covers all steps.
The reason of the caller's own cancel is passed on unchanged and has no such field. Telemetry
keeps a write that never left, and also one with an unknown result, and repeats it with the same
identity. Control answers do the same, and creations are looked up in the server's list first.
Load the package and this entry both as ES modules. The CommonJS build of the
package has its own error classes and does not recognize the errors of this entry.

Each transport has its own 24 active requests and a queue of 64, so a server that
never answers holds up no other connection. All transports of the process share 192
active requests in the helper. When these are taken, a free place goes to the waiting
transports in turn. Seven transports whose servers never answer, each with 24 active
requests, take 168 and do not delay the others, which then share the last 24 places. Eight
take all 192. From then on the others wait until a place becomes free, at the latest by the
deadline of those requests. With 192 active the helper has about 580 open files.
Active requests also count with their answer limit, and with their body when it is larger
than 64 KiB: 24 MiB for each transport and 192 MiB in total. Up to a limit of 1 MiB this
changes nothing. With the largest limit of 8 MiB a transport has three active requests and
the helper 24. The helper needed about 210 MiB with 192 full answers of 1 MiB, and up to
about 410 MiB with answers of 8 MiB in very small chunks.

A GET, PUT or POST keeps its HTTP/1.1 connection for the next request of the same transport.
A PUT or POST takes a kept connection only within two seconds after its last use, so that
the server rarely closes it at the same moment. DELETE always opens its own. A kept
connection is bound to one transport, address, client certificate, key, trust bundle and
IEEE setting. The address check of the host still runs for each request, and the helper
looks at the peer address and the server path again before each one. A connection ends
15 seconds after its last use, when its transport closes, with the first certificate of
the server path or of the client chain that expires, and after any failed request,
unusable answer or bytes behind an answer. A transport keeps at most 24, and active and kept
ones share the 192 places of the helper. The one idle for the longest time makes room.

A PUT, POST or DELETE is sent at most once. By itself curl repeats a request, also a write,
when a kept connection ends before the answer. The helper marks a write just before it starts and
refuses another connection or another start after that. The result is then unknown,
also when the server closed the connection at that moment and received nothing. Review `open_socket` and
`before_http` in `helper.c` on each curl upgrade. The tests count what the server receives.

Bytes that a server sends without a request end the kept connection. Only when they cross the
next request, also a write, are they taken as its answer, because HTTP/1.1 cannot tell them
apart. The Node transport takes them in either case.
Resumption, early data and HTTP/2 stay disabled. A server certificate that
is replaced or withdrawn is noticed with the next new connection.

The default deadline is 30 seconds
including DNS, queueing and redirects. The body limit defaults to 1 MiB and can
reach 8 MiB. Request frames including credentials are capped at 8 MiB, headers
at 64 KiB per direction, each client PEM field at 1 MiB and roots at 2 MiB.

## Updating native dependencies

The library release maintainer monitors upstream curl and GnuTLS security
advisories and Alpine package fixes. Check them before every release. Affected
versions or an unavailable pin require a refresh. Static curl and the private
shared GnuTLS library both require a rebuild. Authenticate replacement archives,
update the Dockerfile digests and versions, and update the version checks in
`helper.c` and `protocol.ts`. The pinned `libcrypto3` must have the OpenSSL version
of the pinned Node. A test compares them. Review licenses and distribute corresponding
source and build changes with the library as required.

GnuTLS priorities combine algorithms across key exchanges. The private build
intersects the resulting suite table with `suites.h` in Node order before use.
Review the insertion in `priority.c` on each upgrade. `verify.inc` registers the
certificate check in curl's `gtls.c`. One line in its `http_chunks.c` ends a connection
with bytes behind the last chunk. The build fails when one of these places is gone,
and a curl library without the check cannot connect. The link step wraps
`gnutls_record_recv`, which passes the decrypted answer to Node, and `gnutls_handshake`.
Both note the number of an alert. Compare ClientHello IDs
against the new Node baseline and investigate any additional or missing suite.
A test also fails when a signature algorithm or group is offered that Node does not.
Run `npm run release:bundle`, `npm run release:verify` and
`packages/tls-helper/test/run.sh` from the repository root. The last command
builds the packed native sources and runs generated peers with networking disabled.
