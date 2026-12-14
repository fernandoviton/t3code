# Product usage data and diagnostics

This build of T3 Code sends no product usage data. It has no analytics, no install ID, and no usage events.

## Relay connection diagnostics

T3 Connect sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to Axiom when a build is configured for it. Turn it off with `T3CODE_TELEMETRY_ENABLED=false`, `DO_NOT_TRACK=1`, `T3CODE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED`, or `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities).

The mobile app has its own switches: **Send crash reports** and **Send connection traces** in **Settings → About T3 Code → Diagnostics**.

## Agent feedback

Agent feedback is turned off in this build. Agents are never offered feedback tools, and `t3 feedback` only reports that it is off. Reports saved by earlier builds stay on this machine; list them with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf).
