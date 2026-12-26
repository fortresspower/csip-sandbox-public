# Fortress polling conformance profile

This profile is the minimum server contract for a partner that wants Fortress to poll and
control assigned devices. Resource paths are opaque. A conforming server must advertise and
honor links; Fortress does not integrate fixed numeric paths.

## Transport and authentication

- Serve HTTPS on a public DNS name and TCP 443 with TLS 1.2 or newer.
- Require a client certificate and validate its chain and validity.
- Authorize the presented leaf by aggregator LFDI in addition to trusting its issuer.
- Reject plaintext, redirects, cross-origin links, URL credentials, and private or reserved
  DNS results for a deployed connection.
- Never require inbound connectivity to Fortress in the polling profile.

The DeviceCapability entry point is `/sep2/capability`. A `401` means the client identity was
not established; `403` means the certificate was verified but its aggregator LFDI is not
authorized. Other client errors should be stable and bounded. Transient overload uses `429` or
`5xx` so Fortress can retry without treating malformed data as recoverable.

## Required resource graph

DeviceCapability must link to Time, EndDeviceList, and MirrorUsagePointList. For each EndDevice,
the server supports:

- list discovery by LFDI with pagination;
- idempotent `POST` to the discovered EndDeviceList and a `Location` response;
- `DELETE` at the discovered EndDevice resource;
- FunctionSetAssignments and assigned DERProgram discovery;
- a DERControlList for programs that advertise events;
- the control's discovered response destination;
- standard MirrorUsagePoint publication; and
- DER status and capability destinations when advertised.

`pollRate` and `postRate` are positive seconds. For pre-provisioned MirrorUsagePoints, Fortress
honors slower rates and clamps faster requests to a five-minute minimum.
For optional per-reading registration, see the
[client-core usage guide](../../README.md#production-shaped-client-core).

On a registered mirror, the example server accepts a `MirrorMeterReading` or a
`MirrorMeterReadingList`. A rejected entry leaves all readings unchanged.

Lists support `s` and `l` pagination. Fortress
requests `l=500` when an advertised initial list link omits `l`; the partner must accept and return
up to 500 items per page, and every `next` link must preserve the server-selected page size. A
smaller page remains protocol-correct, but it does not meet the six-figure production cadence gate.
Links may change, but must remain same-origin and form a bounded, unambiguous graph.

### 100,000-site telemetry capacity

Fortress staggers the first `runDue` work deterministically across each route's advertised interval;
it does not burst 100,000 posts at connection startup. At a 300-second standard telemetry interval,
100,000 sites require an average of about 333 writes/second. Client-core permits at most 32
simultaneous telemetry source reads or writes (enrollment and assignment remain capped at eight).

The local scale gate injects 20 ms write latency and proves that a 60-second slice of that load
completes within its slice. That is fixture evidence, not a claim about a deployed partner. The
dev rehearsal must measure the partner's actual p95 latency, sustainable request rate, throttling,
and retry behavior at the agreed fleet tier before production approval.

## Device identity and assignments

An EndDevice LFDI is stable for one partner/site relationship. Client-core callers supply
40 lowercase hexadecimal characters. Client-core sends a complete
[EndDevice registration](../../README.md#registration-and-grid-settings) on each enrollment
attempt, including retries. The partner stores the identity for discovery. Enrollment, assignment
discovery, and telemetry match server-returned EndDevice `lFDI` and MirrorUsagePoint
`deviceLFDI` values regardless of hexadecimal case.
Case differences do not distinguish devices. Duplicate or ambiguous identities remain an error.

The partner may include the aggregator's own EndDevice in the EndDeviceList. Assignment
discovery skips that entry and lists other unrecognized devices in `unknownLFDIs`.
An unreadable assignment or program list marks each affected device as `unresolved`.
Poll and session results include these devices and those with unreadable event lists in
`unresolvedLFDIs`. A failed read does not imply assignment removal. An explicit cancellation
or supersession still applies to every recipient of the event.

New events use readable recipients immediately. The group is fixed at first selection.
A device that recovers on the next poll cannot join that event. A pending dispatch
keeps the recipients selected before a failed read. A first terminal observation
prevents a later start, including when all recipients were unreadable.

The partner owns assignments. Only EndDevices whose discovered FunctionSetAssignments link to a
DERProgram are targets for that program. Fortress intersects those LFDIs with its registered,
execution-eligible devices and dispatches nobody on a missing, empty, stale, or ambiguous result.
Removing an active assignment cancels the order only for the device that left.

## Initial control profile

The initial interoperable control is a bounded `DERControl` using `opModFixedW`. Its signed integer
value ranges from −10000 to 10000 in hundredths of a percent. Negative values request
charging relative to the maximum charge rate (`setMaxChargeRateW`). Positive values
request delivery relative to maximum power (`setMaxW`) or the maximum discharge rate
(`setMaxDischargeRateW`). The example client uses the discharge rate when available
and falls back to nameplate power for either missing rate. For example, with a 2 kW
charge rate and a 4 kW discharge rate, −2500 requests 500 W of charging and 2500 requests
1 kW of delivery.

The interval uses epoch seconds and has a positive duration. The example server limits it to 900 seconds.
Deployment policy may impose a smaller per-device limit. The example server accepts one mode
per event. Its optional [grid settings](../../README.md#registration-and-grid-settings) extend
the fixed-power profile. For control polling, client-core uses the DERProgramList `pollRate`
unless the DERControlList advertises its own rate.

The server supplies:

- an immutable `mRID`;
- `creationTime`, `EventStatus`, and interval;
- the DERProgram primacy;
- `responseRequired`; and
- `replyTo` whenever a response is requested.

For an existing mRID, only a status transition to cancellation or supersession is allowed. A
material change to timing, program, response contract, or command body requires a new mRID.
Repeated polling and a Fortress-side service restart must not cause a second delivery.

## Lifecycle responses

Fortress preserves the partner mRID in every response and scopes internal idempotency by connection.
The supported outcomes include accepted, started, completed, cancelled, superseded, no participation,
rejected, and failed. Responses are per assigned EndDevice LFDI. Requested terminal responses remain
owed across a partner outage and are retried after recovery.

## Telemetry

The standard MirrorUsagePoint lane carries available active power, reactive power, frequency and
voltage readings. State of charge, connection state and operating state belong to DERStatus.
DERStatus and DERCapability are published at their discovered destinations. A missing measurement
is omitted and never fabricated as zero.

Fortress-only measurements use a separate MirrorUsagePoint and `fortress:*` mRIDs. A generic partner
can ignore that extension lane without affecting standard telemetry. Stale samples are rejected and
telemetry work is isolated from control polling.

## Data handling

Diagnostics may contain the connection ID, LFDI, control IDs, stage, outcome, counts, and timestamps.
They must not contain private keys, PEM bodies, raw XML, gateway serials, arbitrary remote hrefs, or
unbounded partner-provided labels.
