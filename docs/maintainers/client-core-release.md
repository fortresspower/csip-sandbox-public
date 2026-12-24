# Client-core release bundle

> **Maintainer documentation.** Partners integrating with Fortress do not need this page —
> start at [`../partner/start-here.md`](../partner/start-here.md).

The release bundle is how a downstream consumer takes a pinned, reviewable build of
`client-core` without a private npm registry and without depending on this repository's
source layout or a sibling checkout. Everything below happens inside this repository; how a
particular consumer installs the resulting artifact is that consumer's own concern.

## Artifact contract

The bundle contains exactly three output files under the ignored `release/` directory:

- `fortress-csip-client-core-<version>.tgz` — the installable ESM and CommonJS package;
- `manifest.json` — source commit, core and protocol versions, protocol input hashes,
  bundled third-party package names, package file inventory, and tarball SHA-256; and
- `SHA256SUMS` — the standard checksum line for the tarball.

The tarball contains compiled client-core JavaScript and declarations. Its protocol runtime
is compiled from the pinned protocol package, bundled with its runtime dependencies into
`vendor/protocol.js`, and reachable only from the package's internal code. The public export
map exposes only `@fortress-csip/client-core`; it does not expose protocol parsers,
serializers, constants, workspace paths, or `src` files. Public declarations use
client-core-owned `Csip*` types.

The generated package has no runtime registry dependencies. Its smoke test installs with an
empty npm cache and `--offline`, imports the ESM and CommonJS APIs, derives a device LFDI, rejects leaked
protocol exports, and typechecks TypeScript consumers, including deployed TLS material with
a client certificate chain and private key, both with and without explicit custom server trust.

## Build and prove the release

Commit the source first, then run one command from a clean checkout:

```bash
npm ci
npm run release:bundle
```

`release:bundle` performs the release build, not just `npm pack`. It:

1. refuses uncommitted source other than the known local `.mcp.json` file and ignored
   release output;
2. regenerates the protocol catalog and fails if generated source was not committed;
3. force-builds all TypeScript projects so stale incremental metadata cannot hide drift;
4. stages only compiled output and release metadata;
5. bundles the exact compiled protocol runtime and records every protocol input hash;
6. runs `npm pack`, writes the manifest and checksum, verifies the extracted inventory; and
7. installs and exercises the package offline in empty JavaScript and TypeScript fixtures.

Recheck an existing output without rebuilding:

```bash
npm run release:verify
```

Verification fails for a missing file, altered tarball byte, mismatched checksum, changed
file inventory, changed embedded build metadata, protocol bundle drift, a protocol-package
reference in declarations, or a source-only import.

Rebuilding the same source commit must produce byte-identical tarballs and identical
manifests. The test suite performs that double build and corrupts a copy to prove the
negative checksum path.

## Consume the verified artifact

A downstream build installs the tarball from a checked-in path and verifies its SHA-256
against `SHA256SUMS` before installation. Keep the tarball, manifest, and checksum together
in the same change as the dependency bump so a reviewer can re-derive the artifact from the
recorded source commit. The consumer needs no access to this repository at build time and no
registry token.

When the public client-core contract changes, increment the semantic version before
building. Any protocol-runtime change also increments the pinned protocol version and is
visible in the manifest even when the client-core API is unchanged.

## 0.5.0 release note

Adds `CsipConnectionServerTrust` and `CsipTransportOptions.serverTrust`; see
[Per-connection server CA trust](../partner/onboarding.md#per-connection-server-ca-trust)
for the policy contract. The CLI doctor and conformance commands also accept an explicit
server CA on deployed connections. The new public exports require a minor version bump.

After merging the versioned source, follow [Build and prove the release](#build-and-prove-the-release)
from the clean merged commit. Run `npm run test:client-core-scale` to record
the scale report alongside the generated tarball, manifest and checksums. Distribute those
artifacts with the merged source provenance; do not relabel or replace a 0.4.1 artifact.

## 0.6.0 release note

Adds `aggregatorLfdi` to `CsipTransport`, `ResourceClient`, and `AssignmentDiscoveryOptions`.
`createCsipTransport` derives it from `tls.certificate` when available. See
[Device identity and assignments](../partner/conformance-profile.md#device-identity-and-assignments)
for server LFDI matching and aggregator handling.

## 0.6.1 release note

Updates the bundled `fast-xml-parser` runtime dependency to `5.12.1` to address
GHSA-474x-hrwr-fgx4 and GHSA-7cfw-w2rf-f3jc. No public API or behavioral changes.

## 0.7.0 release note

Adds opt-in per-reading-type `MirrorUsagePoint` registration and independent reading
publication (`registerReadingTypes: true` on `TelemetryPublisher.discover`), definition-only
`MirrorMeterReading` protocol support in `@fortress-csip/protocol` `0.2.0`, the full
IEEE 2030.5 `DERStatus` field set with opt-in `statusEncoding: 'standard'` on
`TelemetryProfile`, and per-part measurement timestamps (`TelemetrySample.timestamps`).
Default behavior and legacy wire documents remain unchanged.

## 0.7.1 release note

Client-core now sends complete EndDevice registrations and exposes assigned defaults and
linked curves. See [Registration and grid settings](../../README.md#registration-and-grid-settings)
for client responsibilities. HTTP errors can expose `responseContentType`, and HTTP 408
timeouts now retain the status and response body. Treat response bodies as untrusted data
and keep them out of diagnostics.
