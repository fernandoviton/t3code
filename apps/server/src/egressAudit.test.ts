// @effect-diagnostics nodeBuiltinImport:off globalDate:off - the audit log is plain files under a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  configureEgressAudit,
  flushEgressAudit,
  previewRequestEgressEvent,
  recordEgress,
  redactSecrets,
  resetEgressAudit,
  toEgressAuditRecord,
} from "./egressAudit.ts";

const NOW = new Date("2026-12-14T10:00:00.000Z");

describe("toEgressAuditRecord", () => {
  it("splits a URL and drops its credentials", () => {
    const record = toEgressAuditRecord(
      {
        source: "guard",
        decision: "allowed",
        url: "https://user:hunter2@Example.com:8443/a/b?x=1&token=abc",
        method: "POST",
      },
      NOW,
    );
    expect(record).toEqual({
      time: "2026-12-14T10:00:00.000Z",
      source: "guard",
      decision: "allowed",
      scheme: "https",
      host: "example.com",
      port: 8443,
      method: "POST",
      path: "/a/b",
      query: "x=1&token=***",
      queryLength: 13,
    });
    expect(JSON.stringify(record)).not.toContain("hunter2");
  });

  it("truncates a long query and keeps its full length", () => {
    const record = toEgressAuditRecord(
      {
        source: "preview-browser",
        decision: "observed",
        url: `http://a.test/?q=${"x".repeat(1000)}`,
      },
      NOW,
    );
    expect(record.query).toHaveLength(256);
    expect(record.queryLength).toBe(1002);
    expect(record.port).toBe(80);
  });

  it("truncates commands and redacts credentials in them", () => {
    const record = toEgressAuditRecord(
      {
        source: "agent-tool",
        decision: "observed",
        tool: "shell",
        command: `curl -H "Authorization: Bearer sk-ant-abcdefghijklmnop" https://bob:pw@x.test/ ${"y".repeat(600)}`,
        threadId: "thread-1",
        provider: "claudeAgent",
      },
      NOW,
    );
    expect(record.command).toHaveLength(512);
    expect(record.commandLength).toBeGreaterThan(512);
    expect(record.command).not.toContain("sk-ant-abcdefghijklmnop");
    expect(record.command).not.toContain("bob:pw");
    expect(record.threadId).toBe("thread-1");
  });

  it("redacts common secrets", () => {
    expect(redactSecrets("git clone https://x:ghp_0123456789abcdef@github.com/a/b")).toBe(
      "git clone https://***@github.com/a/b",
    );
    expect(redactSecrets("curl -u alice:secret https://a.test")).toBe(
      "curl -u alice:*** https://a.test",
    );
    expect(redactSecrets("echo ghp_0123456789abcdefABCD")).toBe("echo ghp_***");
    expect(redactSecrets("https://a.test/?api_key=k1&b=2")).toBe("https://a.test/?api_key=***&b=2");
  });
});

describe("previewRequestEgressEvent", () => {
  it("records web requests from the preview browser and skips local schemes", () => {
    expect(
      previewRequestEgressEvent({
        url: "https://cdn.test/app.js",
        method: "GET",
        threadId: "thread-9",
        navigation: false,
      }),
    ).toEqual({
      source: "preview-browser",
      decision: "observed",
      url: "https://cdn.test/app.js",
      method: "GET",
      threadId: "thread-9",
      tool: "request",
    });
    expect(
      previewRequestEgressEvent({
        url: "https://a.test/",
        method: "GET",
        threadId: "t",
        navigation: true,
      })?.tool,
    ).toBe("navigate");
    for (const url of [
      "data:text/plain,hi",
      "blob:https://a.test/1",
      "about:blank",
      "chrome://gpu",
    ]) {
      expect(
        previewRequestEgressEvent({ url, method: "GET", threadId: "t", navigation: false }),
      ).toBeUndefined();
    }
  });
});

describe("audit log files", () => {
  let directory: string;
  const warnings: Array<string> = [];

  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-egress-audit-"));
    warnings.length = 0;
  });
  afterEach(() => {
    resetEgressAudit();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  const logDir = () => NodePath.join(directory, "egress");
  const readDay = (day: string) =>
    NodeFS.readFileSync(NodePath.join(logDir(), `egress-${day}.ndjson`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  const configure = (env: Record<string, string> = {}, now = () => NOW) =>
    configureEgressAudit({
      directory: logDir(),
      env,
      warn: (line) => warnings.push(line),
      now,
    });

  it("keeps records made before it is configured and writes them owner-only", async () => {
    resetEgressAudit(() => NOW);
    recordEgress({ source: "guard", decision: "refused", url: "https://evil.test/x" });
    configure();
    recordEgress({
      source: "html-render-proxy",
      decision: "allowed",
      host: "github.com",
      port: 443,
    });
    await flushEgressAudit();
    const records = readDay("2026-12-14");
    expect(records.map((record) => record.host)).toEqual(["evil.test", "github.com"]);
    expect(NodeFS.statSync(logDir()).mode & 0o777).toBe(0o700);
    expect(NodeFS.statSync(NodePath.join(logDir(), "egress-2026-12-14.ndjson")).mode & 0o777).toBe(
      0o600,
    );
  });

  it("skips loopback traffic unless it was refused", async () => {
    resetEgressAudit(() => NOW);
    configure();
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1/",
      "http://[::1]/",
      "http://a.localhost/",
    ]) {
      recordEgress({ source: "guard", decision: "allowed", url });
    }
    recordEgress({ source: "html-render-proxy", decision: "refused", host: "127.0.0.1", port: 80 });
    recordEgress({ source: "guard", decision: "allowed", url: "https://100.101.102.103/" });
    await flushEgressAudit();
    expect(readDay("2026-12-14").map((record) => record.host)).toEqual([
      "127.0.0.1",
      "100.101.102.103",
    ]);
  });

  it("deletes days past retention and the oldest days over the size cap", async () => {
    NodeFS.mkdirSync(logDir(), { recursive: true });
    const write = (day: string, bytes: number) =>
      NodeFS.writeFileSync(NodePath.join(logDir(), `egress-${day}.ndjson`), "x".repeat(bytes));
    write("2026-09-01", 100);
    write("2026-12-01", 100);
    write("2026-12-05", 100);
    write("2026-12-10", 100);
    NodeFS.writeFileSync(NodePath.join(logDir(), "unrelated.txt"), "keep");
    resetEgressAudit(() => NOW);
    configureEgressAudit({
      directory: logDir(),
      env: { T3CODE_EGRESS_LOG_DAYS: "30" },
      warn: (line) => warnings.push(line),
      now: () => NOW,
      maxBytes: 250,
    });
    recordEgress({ source: "guard", decision: "allowed", url: "https://github.com/" });
    await flushEgressAudit();
    expect(NodeFS.readdirSync(logDir()).sort()).toEqual([
      "egress-2026-12-05.ndjson",
      "egress-2026-12-10.ndjson",
      "egress-2026-12-14.ndjson",
      "unrelated.txt",
    ]);
  });

  it("keeps a year by default", async () => {
    NodeFS.mkdirSync(logDir(), { recursive: true });
    for (const day of ["2025-12-13", "2025-12-15", "2026-03-01"]) {
      NodeFS.writeFileSync(NodePath.join(logDir(), `egress-${day}.ndjson`), "{}\n");
    }
    resetEgressAudit(() => NOW);
    configure();
    recordEgress({ source: "guard", decision: "allowed", url: "https://github.com/" });
    await flushEgressAudit();
    expect(NodeFS.readdirSync(logDir()).sort()).toEqual([
      "egress-2025-12-15.ndjson",
      "egress-2026-03-01.ndjson",
      "egress-2026-12-14.ndjson",
    ]);
  });

  it("takes the size cap from T3CODE_EGRESS_LOG_MAX_MB", async () => {
    NodeFS.mkdirSync(logDir(), { recursive: true });
    const big = "x".repeat(600 * 1024);
    for (const day of ["2026-12-01", "2026-12-02"]) {
      NodeFS.writeFileSync(NodePath.join(logDir(), `egress-${day}.ndjson`), big);
    }
    resetEgressAudit(() => NOW);
    configure({ T3CODE_EGRESS_LOG_MAX_MB: "1" });
    recordEgress({ source: "guard", decision: "allowed", url: "https://github.com/" });
    await flushEgressAudit();
    expect(NodeFS.readdirSync(logDir()).sort()).toEqual([
      "egress-2026-12-02.ndjson",
      "egress-2026-12-14.ndjson",
    ]);
  });

  it("writes nothing when T3CODE_EGRESS_LOG_DAYS=0", async () => {
    resetEgressAudit(() => NOW);
    configure({ T3CODE_EGRESS_LOG_DAYS: "0" });
    recordEgress({ source: "guard", decision: "allowed", url: "https://github.com/" });
    await flushEgressAudit();
    expect(NodeFS.existsSync(logDir())).toBe(false);
  });

  it("never throws into callers and warns once when it cannot write", async () => {
    NodeFS.writeFileSync(logDir(), "not a directory");
    resetEgressAudit(() => NOW);
    configure();
    expect(() => {
      recordEgress({ source: "guard", decision: "allowed", url: "https://github.com/" });
      recordEgress({ source: "guard", decision: "allowed", url: "https://api.github.com/" });
    }).not.toThrow();
    await flushEgressAudit();
    recordEgress({ source: "guard", decision: "allowed", url: "https://codeload.github.com/" });
    await flushEgressAudit();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("egress audit log");
  });
});
