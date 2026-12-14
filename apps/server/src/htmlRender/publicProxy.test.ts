// @effect-diagnostics nodeBuiltinImport:off - raw sockets speak SOCKS5 to the proxy.
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import type * as NodeDns from "node:dns";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { configureEgressAudit, flushEgressAudit, resetEgressAudit } from "../egressAudit.ts";
import { installEgressGuard } from "../egressGuard.ts";
import { publicProxy } from "./publicProxy.ts";

const OWN_PUBLIC_IPV4 = "198.51.100.7";
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    networkInterfaces: () => ({
      ...actual.networkInterfaces(),
      "t3-test": [
        {
          address: OWN_PUBLIC_IPV4,
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: `${OWN_PUBLIC_IPV4}/24`,
        },
      ],
    }),
  };
});

// Clash and Mihomo answer every name from 198.18.0.0/16 in fake-IP mode.
const TEST_DNS: Record<string, ReadonlyArray<{ address: string; family: number }>> = {
  "cdn.fake-ip.test": [{ address: "198.18.2.40", family: 4 }],
  "mixed.fake-ip.test": [
    { address: "93.184.215.14", family: 4 },
    { address: "198.18.2.41", family: 4 },
  ],
};
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeDnsPromises>();
  return {
    ...actual,
    lookup: (host: string, options: NodeDns.LookupOptions) =>
      TEST_DNS[host] ? Promise.resolve(TEST_DNS[host]) : actual.lookup(host, options),
  };
});

const connectThrough = (proxyPort: number, target: Buffer, version = 5) =>
  Effect.callback<{ readonly code: number; readonly socket: NodeNet.Socket }>((resume) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(Buffer.concat([Buffer.from([version, 1, 0]), target]));
    });
    // The proxy may reset a refused connection.
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 12) resume(Effect.succeed({ code: received[3]!, socket }));
    });
    socket.on("close", () => resume(Effect.succeed({ code: received[3] ?? -1, socket })));
  });

const ipv4Target = (address: string, port: number) => {
  const target = Buffer.alloc(7);
  target[0] = 1;
  address.split(".").forEach((octet, index) => (target[1 + index] = Number(octet)));
  target.writeUInt16BE(port, 5);
  return target;
};

const ipv6Target = (address: string, port: number) => {
  const target = Buffer.alloc(19);
  target[0] = 4;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  groups.forEach((group, index) => target.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2));
  target.writeUInt16BE(port, 17);
  return target;
};

const toHexPair = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const domainTarget = (host: string, port: number) => {
  const name = Buffer.from(host, "latin1");
  const target = Buffer.alloc(4 + name.length);
  target[0] = 3;
  target[1] = name.length;
  name.copy(target, 2);
  target.writeUInt16BE(port, 2 + name.length);
  return target;
};

describe("publicProxy", () => {
  it.effect("refuses loopback and private targets, by address or by name", () =>
    Effect.gen(function* () {
      const { port } = yield* publicProxy;
      for (const target of [
        ipv4Target("127.0.0.1", 80),
        ipv4Target("10.1.2.3", 80),
        ipv4Target("169.254.169.254", 80),
        ipv4Target("198.18.0.1", 80),
        domainTarget("localhost", 80),
        ipv6Target("64:ff9b::7f00:1", 80),
        ipv6Target("64:ff9b::a00:1", 80),
        ipv6Target("2002:7f00:1::1", 80),
        ipv6Target("2001::1", 80),
        ipv6Target("::7f00:1", 80),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      const { code, socket } = yield* connectThrough(port, ipv4Target("1.1.1.1", 0));
      socket.destroy();
      expect(code).toBe(7);
    }),
  );

  it.effect("refuses fake-IP names and records hosts whose every address is fake", () =>
    Effect.gen(function* () {
      const { port, fakeIpHosts } = yield* publicProxy;
      for (const host of ["cdn.fake-ip.test", "mixed.fake-ip.test"]) {
        const { code, socket } = yield* connectThrough(port, domainTarget(host, 443));
        socket.destroy();
        expect(code).toBe(2);
      }
      expect([...fakeIpHosts]).toEqual([["cdn.fake-ip.test", "198.18.2.40"]]);
    }),
  );

  it.effect("refuses every address this machine holds, even a public one", () =>
    Effect.gen(function* () {
      const { port } = yield* publicProxy;
      const own = Object.values(NodeOS.networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && !entry.address.startsWith("fe80"));
      const targets = own.flatMap((entry) =>
        entry.family === "IPv6"
          ? [ipv6Target(entry.address, 80)]
          : [
              ipv4Target(entry.address, 80),
              ipv6Target(`::ffff:${toHexPair(entry.address)}`, 80),
              ipv6Target(`64:ff9b::${toHexPair(entry.address)}`, 80),
            ],
      );
      for (const target of targets) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
    }),
  );

  it.effect("refuses hosts the egress guard does not allow, before resolving them", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      yield* Effect.acquireRelease(
        Effect.sync(() => installEgressGuard({ env: {}, warn: (line) => warnings.push(line) })),
        (guard) => Effect.sync(() => guard?.uninstall()),
      );
      const { port, fakeIpHosts } = yield* publicProxy;
      for (const target of [
        ipv4Target("93.184.215.14", 443),
        domainTarget("cdn.fake-ip.test", 443),
        domainTarget("evil.example", 443),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      // A DNS lookup would have recorded the fake-IP name.
      expect(fakeIpHosts.size).toBe(0);
      expect(warnings.map((line) => line.split(";")[0])).toEqual([
        "[egress-guard] refused outbound request to 93.184.215.14",
        "[egress-guard] refused outbound request to cdn.fake-ip.test",
        "[egress-guard] refused outbound request to evil.example",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("records every CONNECT in the egress audit log", () =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proxy-audit-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          resetEgressAudit();
          NodeFS.rmSync(directory, { recursive: true, force: true });
        }),
      );
      resetEgressAudit();
      configureEgressAudit({ directory, env: {}, warn: () => {} });
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          installEgressGuard({ env: { T3CODE_EGRESS_ALLOW: "192.0.2.1" }, warn: () => {} }),
        ),
        (guard) => Effect.sync(() => guard?.uninstall()),
      );
      const { port } = yield* publicProxy;
      for (const target of [domainTarget("evil.example", 443), ipv4Target("127.0.0.1", 80)]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      // TEST-NET-1 never answers, so this CONNECT stays pending; it is recorded when it starts.
      const pending = NodeNet.connect(port, "127.0.0.1", () => {
        pending.write(Buffer.from([5, 1, 0]));
        pending.write(Buffer.concat([Buffer.from([5, 1, 0]), ipv4Target("192.0.2.1", 443)]));
      });
      pending.on("error", () => {});
      const recorded = async () => {
        await flushEgressAudit();
        const [file] = NodeFS.readdirSync(directory);
        return (
          file !== undefined &&
          NodeFS.readFileSync(NodePath.join(directory, file), "utf8").includes("192.0.2.1")
        );
      };
      yield* Effect.promise(() => expect.poll(recorded).toBe(true));
      pending.destroy();
      const [file] = NodeFS.readdirSync(directory);
      const records = NodeFS.readFileSync(NodePath.join(directory, file!), "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const { time: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
          return rest;
        });
      expect(records).toEqual([
        {
          source: "html-render-proxy",
          decision: "refused",
          host: "evil.example",
          port: 443,
          reason: "not allowed",
        },
        {
          source: "html-render-proxy",
          decision: "refused",
          host: "127.0.0.1",
          port: 80,
          reason: "local or unresolvable address",
        },
        { source: "html-render-proxy", decision: "allowed", host: "192.0.2.1", port: 443 },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("closes every connection when its scope closes", () =>
    Effect.gen(function* () {
      const socket = yield* Effect.scoped(
        Effect.gen(function* () {
          const { port } = yield* publicProxy;
          return yield* Effect.callback<NodeNet.Socket>((resume) => {
            const client = NodeNet.connect(port, "127.0.0.1", () => {
              client.write(Buffer.from([5, 1, 0]));
              resume(Effect.succeed(client));
            });
            client.on("error", () => {});
          });
        }),
      );
      yield* Effect.callback<void>((resume) => {
        if (socket.closed) return resume(Effect.void);
        socket.once("close", () => resume(Effect.void));
      });
      expect(socket.closed).toBe(true);
    }),
  );
});
