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
`vendor/protocol.js`, and reachable only from the package's internal code. The package root
keeps its Node transport. The optional [TLS helper](tls-helper.md) has a separate
`./tls-helper` export and matching build inputs in `native/`. Protocol parsers,
serializers, constants and workspace paths stay private.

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
4. stages compiled output, native build inputs and release metadata,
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

## 0.7.2 release note

Use one live writer per store and connection. Share the same store instance across
pollers, sessions and responders. Separate wrappers or processes need external
serialization. No new store or sink method is required.

A new event immediately includes eligible devices with a readable route for its
program. Failure of another control list protects existing assignments from
removal without blocking admission. When assignment discovery fails for a device,
use its last known program membership. A device with no known membership stays
out. Later confirmed departures follow the usual removal procedure. A first cancellation or supersession prevents a later
start even if no device was readable. No control starts at or beyond its latest end.
After uncertain dispatch, `reconcile` must inspect the exact original intent without
creating work. Only `not-admitted` permits a retry for the remaining live recipients.
During a randomized extension, loss of the program still cancels the order. Removal
of the event alone at its nominal end is expected after handover.

Report outcomes per device. An unnamed report covers current recipients. A former
recipient can still finish by name. Both `recordOutcome` and `queueControlResponse`
require a stored route. Reports during admission are provisional. The first final
host report closes the recipient even when responses are disabled. A lifecycle
callback covers the unfinished devices of one decision. If it throws, the whole
group is retried except for devices that have since finished. Handle repeated
calls idempotently. Stored group updates are delivered without splitting.

Flushes send up to eight responses concurrently. Within each device and event,
receipt precedes start and the final comes last. A host final may replace an
unattempted poll choice. Once attempted, only the identical payload can be retried.
If a POST succeeds but recording success fails, the same store instance retries
only the save. A restart in that interval can repeat the POST.
Each resource request has one deadline including DNS, using the transport's
`timeoutMs` or 30 seconds by default. A timeout leaves delivery uncertain.
Inspect `responses.held` or `flushResponses().held` for pairs requiring reconciliation
after contradictory non-admission or multiple credible legacy finals.

Persist the entire control and all effects, including sent finals. Use
`completeControlAdmission` to replace the order and insert missing effects atomically.
Replace an existing effect only when a host final matches an unsent, unattempted
poll effect under the same ID. Preserve the host time and origin in that case.
Retain `pendingRemovalLFDIs`, `removedLFDIs`, `completedLFDIs`, `provisionalResponses`
and `finalStatusByLFDI` on the control, plus `origin`, `attempted` and `discarded` on
responses. An empty final map marks a normalized order. A null entry holds a device.
The first flush checks old records for discarded status 252 on accepted orders.
A legacy final can be repeated after an uncertain delivery. Silent completion
missing from old records cannot be reconstructed. Finish the open events of a 0.3.x host
before upgrading it: those records do not show what the host has already settled.

Always use the returned `reconcileFleet` snapshot, including after a 409 when
`inventoryChanged` is false. Inspect `failures` for unsuccessful creations. Local
failures have status 0 and reason `unreadable-identity`, `invalid-link` or `absent`.
A malformed identity prevents proving absence of unmatched devices. An unusable
link affects only its own device. Telemetry discovery skips both unresolved and
absent devices. In partial assignment snapshots supply `goneLFDIs` (possibly empty)
to distinguish confirmed absences from devices outside the caller's inventory.
Omitting the field retains full-inventory behavior. Preserve `eligible: false` on
device assignments observed solely for earlier orders.

Discovery reports unknown devices in `unknownLFDIs` and marks unreadable assignments
with `unresolved`. Poll and session results include `unresolvedLFDIs` for assignment
and control list failures. A missing optional program or event list contributes no
events. Short pages continue by offset and only parsed resources enter the ETag cache.

A new event uses the union of recipients across routes and their most important primacy.
Check `rejectedControlMrids` on poll and session results for conflicting copies or material changes.
Other events continue in the same round. The intent carries optional `randomizeStart` and
`randomizeDuration` limits in seconds. Assignment tracking includes both positive extensions.
Sinks should report completion per device and ignore late cancellations for finished orders.

Program priority changes leave existing events intact. For 0.7.1 records the client also checks the original fingerprint
using the priority saved with the intent. No store migration or re-enrollment is required.

### Conditions for the host

Treat the store as a unit. If a read or write fails, stop the round and repeat it
once storage recovers. Host calls on one connection run one after another. Return
promptly, do the work outside the call, never wait in one callback for another
and set your own time limit. A custom transport must stop the request when its
abort signal fires or an identical response can arrive late. Repeated calls must be
harmless because a device that already sent status 6 or 7 under 0.7.1 may trigger
another cancellation callback when it leaves the fleet after upgrade.

## 0.7.1 release note

Client-core now sends complete EndDevice registrations and exposes assigned defaults and
linked curves. See [Registration and grid settings](../../README.md#registration-and-grid-settings)
for client responsibilities. HTTP errors can expose `responseContentType`, and HTTP 408
timeouts now retain the status and response body. Treat response bodies as untrusted data
and keep them out of diagnostics.

## 0.8.0 release note

Adds `ResourceClient.derCurves(href)`. It reads every `DERCurve` of a `DERCurveList` with the
paging, ETag store and size limits of the other lists, and reads each curve as `derCurve` does.
`CsipDerProgram` gains the optional `DERCurveListLink`, which `ResourceClient.derPrograms()`
returns when the program has a usable link. A link without a usable address is left out and
does not refuse the program list. Protocol `0.3.0` adds the list reader.

Discovery, the control poller and the stored records are unchanged, and none of them reads the
curve list. No store migration is required. The method returns the curves only: the
IEEE 2030.5-2018 `DERCurveList` carries no poll rate, so the caller chooses how often to read it.
