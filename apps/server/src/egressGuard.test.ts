// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - the test drives real fetch, http(s) and WebSocket clients against a local server.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  configureEgressAudit,
  flushEgressAudit,
  normalizeHost,
  resetEgressAudit,
} from "./egressAudit.ts";
import {
  DEFAULT_EGRESS_ALLOW,
  EGRESS_DENIED_CODE,
  type InstalledEgressGuard,
  egressRefusal,
  installEgressGuard,
  makeEgressPolicy,
  parseEgressAllowEnv,
  requestTargetHost,
} from "./egressGuard.ts";

describe("egress policy", () => {
  const policy = makeEgressPolicy([
    ...DEFAULT_EGRESS_ALLOW,
    ...parseEgressAllowEnv("Extra.test, *.example.com"),
  ]);

  it.each([
    "api.anthropic.com",
    "API.Anthropic.COM.",
    "localhost",
    "foo.localhost",
    "127.0.0.1",
    "127.4.5.6",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "fd7a:115c:a1e0::1",
    "[fd7a:115c:a1e0:ab12::5]",
    "my-box.taila62f6c.ts.net",
    "github.com",
    "github-production-user-asset-6210df.s3.amazonaws.com",
    "github-production-repository-file-5c1aeb.s3.amazonaws.com",
    "github-cloud.s3.amazonaws.com",
    "api.github.com",
    "codeload.github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "extra.test",
    "a.b.example.com",
  ])("allows %s", (host) => {
    expect(policy.isAllowed(host)).toBe(true);
  });

  it.each([
    "anthropic.com",
    "statsig.anthropic.com",
    "api.anthropic.com.evil.com",
    "evilgithub.com",
    "github.com.evil.com",
    "gist.github.com",
    "githubusercontent.com",
    "evilts.net",
    "ts.net",
    "my-box.tail1234.ts.net",
    "taila62f6c.ts.net.evil.com",
    "s3.amazonaws.com",
    "evil-bucket.s3.amazonaws.com",
    "example.com",
    "sub.extra.test",
    "registry.npmjs.org",
    "8.8.8.8",
    "100.128.0.1",
    "10.0.0.1",
    "fd7a:115c:a1e1::1",
    "2606:4700::1111",
    "",
  ])("refuses %s", (host) => {
    expect(policy.isAllowed(host)).toBe(false);
  });

  it("accepts CIDR entries from the environment", () => {
    const lan = makeEgressPolicy(parseEgressAllowEnv("192.168.1.0/24"));
    expect(lan.isAllowed("192.168.1.20")).toBe(true);
    expect(lan.isAllowed("192.168.2.20")).toBe(false);
  });

  it("normalizes hosts", () => {
    expect(normalizeHost("[::FFFF:127.0.0.1]")).toBe("127.0.0.1");
    expect(normalizeHost("GitHub.com.")).toBe("github.com");
  });

  it("reads the target host of http.request arguments", () => {
    expect(requestTargetHost(["https://evil.test/x"])).toBe("evil.test");
    expect(requestTargetHost([new URL("http://[::1]:3000/")])).toBe("[::1]");
    expect(requestTargetHost(["http://a.test/", { hostname: "b.test" }])).toBe("b.test");
    expect(requestTargetHost([{ host: "c.test", port: 443 }])).toBe("c.test");
    expect(requestTargetHost([{ port: 80 }])).toBe("localhost");
    expect(requestTargetHost([{ socketPath: "/tmp/s.sock" }])).toBeUndefined();
  });
});

describe("installEgressGuard", () => {
  const slots = [Symbol.for("undici.globalDispatcher.1"), Symbol.for("undici.globalDispatcher.2")];
  const globals = globalThis as unknown as Record<symbol, unknown>;
  void globalThis.WebSocket;
  const originalDispatchers = slots.map((slot) => globals[slot]);

  let server: NodeHttp.Server;
  let port = 0;
  const seen: Array<string> = [];
  let guard: InstalledEgressGuard | undefined;
  const warnings: Array<string> = [];

  beforeAll(async () => {
    server = NodeHttp.createServer((request, response) => {
      seen.push(`${request.headers.host} ${request.url}`);
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as NodeNet.AddressInfo).port;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  afterEach(() => {
    guard?.uninstall();
    guard = undefined;
    slots.forEach((slot, index) => {
      globals[slot] = originalDispatchers[index];
    });
    seen.length = 0;
    warnings.length = 0;
  });

  const install = (env: Record<string, string> = {}) => {
    guard = installEgressGuard({ env, warn: (message) => warnings.push(message) });
  };

  const denialOf = (error: unknown) => {
    const cause = (error as { cause?: { code?: string; host?: string } }).cause;
    return cause?.code ?? (error as { code?: string }).code;
  };

  it("lets global fetch reach loopback", async () => {
    install();
    const response = await fetch(`http://127.0.0.1:${port}/allowed`);
    expect(await response.text()).toBe("ok");
  });

  it("refuses global fetch to a disallowed host without a network attempt", async () => {
    install();
    const error = await fetch("http://blocked.invalid/x").catch((cause: unknown) => cause);
    expect(denialOf(error)).toBe(EGRESS_DENIED_CODE);
    await fetch("https://blocked.invalid/y").catch(() => undefined);
    expect(warnings).toEqual([
      "[egress-guard] refused outbound request to blocked.invalid; set T3CODE_EGRESS_ALLOW=blocked.invalid to allow it.",
    ]);
  });

  it("refuses npm undici's fetch, which uses its own dispatcher slot", async () => {
    install();
    const error = await Undici.fetch("http://blocked.invalid/").catch((cause: unknown) => cause);
    expect(denialOf(error)).toBe(EGRESS_DENIED_CODE);
  });

  it("fails a WebSocket to a disallowed host", async () => {
    install();
    const socket = new WebSocket("ws://blocked.invalid/socket");
    const closeCode = await new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code));
    });
    expect(closeCode).toBe(1006);
    expect(warnings[0]).toContain("blocked.invalid");
  });

  it("refuses node:http and node:https with an error event", async () => {
    install();
    const viaGet = await new Promise<unknown>((resolve) => {
      NodeHttp.get("http://blocked.invalid/a", () => resolve("response")).on("error", resolve);
    });
    expect(denialOf(viaGet)).toBe(EGRESS_DENIED_CODE);
    const viaRequest = await new Promise<unknown>((resolve) => {
      const request = NodeHttps.request({ hostname: "8.8.8.8", path: "/" }, () =>
        resolve("response"),
      );
      request.on("error", resolve);
      request.end();
    });
    expect(denialOf(viaRequest)).toBe(EGRESS_DENIED_CODE);
    const local = await new Promise<string>((resolve, reject) => {
      NodeHttp.get(`http://localhost:${port}/local`, (response) => {
        response.resume();
        resolve(String(response.statusCode));
      }).on("error", reject);
    });
    expect(local).toBe("200");
  });

  it("decides on the target host, not the proxy, when a proxy dispatcher is installed", async () => {
    Undici.setGlobalDispatcher(
      new Undici.EnvHttpProxyAgent({ httpProxy: `http://127.0.0.1:${port}` }),
    );
    install();
    const response = await fetch("http://api.anthropic.com/v1/ping");
    expect(await response.text()).toBe("ok");
    expect(seen).toEqual(["api.anthropic.com http://api.anthropic.com/v1/ping"]);
    const error = await fetch("http://blocked.invalid/").catch((cause: unknown) => cause);
    expect(denialOf(error)).toBe(EGRESS_DENIED_CODE);
    expect(seen).toHaveLength(1);
  });

  it("allows extra hosts from T3CODE_EGRESS_ALLOW", async () => {
    Undici.setGlobalDispatcher(
      new Undici.EnvHttpProxyAgent({ httpProxy: `http://127.0.0.1:${port}` }),
    );
    install({ T3CODE_EGRESS_ALLOW: "*.extra.invalid" });
    const response = await fetch("http://svc.extra.invalid/hi");
    expect(await response.text()).toBe("ok");
  });

  it("does nothing when T3CODE_EGRESS_GUARD=off", async () => {
    install({ T3CODE_EGRESS_GUARD: "off" });
    expect(guard).toBeUndefined();
    const error = await fetch("http://blocked.invalid/").catch((cause: unknown) => cause);
    expect(denialOf(error)).not.toBe(EGRESS_DENIED_CODE);
  });

  it("exposes the installed policy for raw socket callers", () => {
    expect(egressRefusal("evil.invalid")).toBeUndefined();
    install();
    expect(egressRefusal("api.anthropic.com")).toBeUndefined();
    expect(egressRefusal("Evil.invalid")?.message).toContain("evil.invalid");
    expect(warnings).toHaveLength(1);
    guard?.uninstall();
    guard = undefined;
    expect(egressRefusal("evil.invalid")).toBeUndefined();
  });

  it("records allowed and refused requests in the audit log", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-egress-guard-audit-"));
    try {
      resetEgressAudit();
      configureEgressAudit({ directory, env: {}, warn: () => {} });
      Undici.setGlobalDispatcher(
        new Undici.EnvHttpProxyAgent({ httpProxy: `http://127.0.0.1:${port}` }),
      );
      install();
      await (await fetch("http://api.anthropic.com/v1/ping?beta=1", { method: "POST" })).text();
      await fetch("http://blocked.invalid/a").catch(() => undefined);
      await fetch("http://blocked.invalid/b").catch(() => undefined);
      await new Promise((resolve) => {
        NodeHttps.get("https://8.8.8.8/dns-query?name=x").on("error", resolve);
      });
      await (await fetch(`http://127.0.0.1:${port}/local`)).text();
      await flushEgressAudit();
      const [file] = NodeFS.readdirSync(directory);
      const records = NodeFS.readFileSync(NodePath.join(directory, file!), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records.map(({ time: _time, ...rest }) => rest)).toEqual([
        {
          source: "guard",
          decision: "allowed",
          scheme: "http",
          host: "api.anthropic.com",
          port: 80,
          method: "POST",
          path: "/v1/ping",
          query: "beta=1",
          queryLength: 6,
        },
        {
          source: "guard",
          decision: "refused",
          scheme: "http",
          host: "blocked.invalid",
          port: 80,
          method: "GET",
          path: "/a",
        },
        {
          source: "guard",
          decision: "refused",
          scheme: "http",
          host: "blocked.invalid",
          port: 80,
          method: "GET",
          path: "/b",
        },
        {
          source: "guard",
          decision: "refused",
          scheme: "https",
          host: "8.8.8.8",
          port: 443,
          method: "GET",
          path: "/dns-query",
          query: "name=x",
          queryLength: 6,
        },
      ]);
      expect(warnings).toHaveLength(2);
    } finally {
      resetEgressAudit();
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("restores the original functions on uninstall", () => {
    const request = NodeHttp.request;
    install();
    expect(NodeHttp.request).not.toBe(request);
    guard?.uninstall();
    guard = undefined;
    expect(NodeHttp.request).toBe(request);
  });
});
