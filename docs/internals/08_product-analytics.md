# Product analytics

This fork has no product analytics. The server never sends usage events, never creates an install
ID, and has no analytics host or ingest key. Agent feedback is forced off for agents because it had
no destination other than T3's ingest.

## Wire compatibility

Upstream clients (the App Store mobile app, app.t3.codes) still send analytics metadata: client
surface and version query parameters and hashed owner IDs (`clientOwner`, `clientDevice`) on the
WebSocket URL, and the `agentFeedback` setting and answer RPC. Keep accepting them and drop the
data. Do not remove those fields from `packages/contracts`, or those clients break.

## Not analytics

- Relay tracing ([`relayTracing.ts`](../../apps/server/src/cloud/relayTracing.ts)) only runs when
  a build bakes in a relay tracing endpoint, which this fork's builds do not. `DO_NOT_TRACK`,
  `T3CODE_TELEMETRY_ENABLED` and the managed policy's `telemetry: false` still turn it off.
- OTLP export goes only to endpoints the user configures.
