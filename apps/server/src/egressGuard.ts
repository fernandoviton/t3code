// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalConsole:off -- Runs on raw Node HTTP before the Effect runtime starts; fetch callers see a plain Error.
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

// Deny-by-default guard for the server's own outbound HTTP(S)/WebSocket traffic. It checks the
// target host (never a proxy's) on every undici global dispatcher slot and http(s).request/get.
// Not covered: raw net/tls sockets, a fetch given its own dispatcher, a global dispatcher replaced
// after install, and child processes (provider CLIs, git).

import { normalizeHost, recordEgress } from "./egressAudit.ts";

const requireBuiltin = NodeModule.createRequire(import.meta.url);

const EGRESS_ALLOW_ENV = "T3CODE_EGRESS_ALLOW";
const EGRESS_GUARD_ENV = "T3CODE_EGRESS_GUARD";
export const EGRESS_DENIED_CODE = "T3CODE_EGRESS_DENIED";

export const DEFAULT_EGRESS_ALLOW: ReadonlyArray<string> = [
  "api.anthropic.com",
  "localhost",
  "*.localhost",
  // Our tailnet only: other tailnets' Funnel hosts are public.
  "*.taila62f6c.ts.net",
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "*.githubusercontent.com",
  // GitHub media redirects to these buckets.
  "github-production-user-asset-6210df.s3.amazonaws.com",
  "github-production-repository-file-5c1aeb.s3.amazonaws.com",
  "github-cloud.s3.amazonaws.com",
  "127.0.0.0/8",
  "::1/128",
  "0.0.0.0/32",
  "::/128",
  "100.64.0.0/10",
  "fd7a:115c:a1e0::/48",
];

class EgressDeniedError extends Error {
  readonly code = EGRESS_DENIED_CODE;
  readonly host: string;
  constructor(host: string) {
    super(
      `Outbound request to ${host} was refused by the T3 Code egress guard. ` +
        `Add it to ${EGRESS_ALLOW_ENV} to allow it.`,
    );
    this.name = "EgressDeniedError";
    this.host = host;
  }
}

export interface EgressPolicy {
  readonly isAllowed: (host: string) => boolean;
}

export function makeEgressPolicy(entries: ReadonlyArray<string>): EgressPolicy {
  const exact = new Set<string>();
  const suffixes: Array<string> = [];
  const subnets = new NodeNet.BlockList();
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    const cidr = /^(.+)\/(\d+)$/.exec(entry);
    if (cidr) {
      const address = normalizeHost(cidr[1]!);
      const family = NodeNet.isIP(address);
      if (family !== 0) subnets.addSubnet(address, Number(cidr[2]), family === 6 ? "ipv6" : "ipv4");
    } else if (entry.startsWith("*.") || entry.startsWith(".")) {
      suffixes.push(`.${entry.replace(/^\*?\./, "")}`);
    } else {
      exact.add(normalizeHost(entry));
    }
  }
  return {
    isAllowed: (host) => {
      const normalized = normalizeHost(host);
      if (normalized === "") return false;
      const family = NodeNet.isIP(normalized);
      if (family !== 0) {
        return exact.has(normalized) || subnets.check(normalized, family === 6 ? "ipv6" : "ipv4");
      }
      return exact.has(normalized) || suffixes.some((suffix) => normalized.endsWith(suffix));
    },
  };
}

export function parseEgressAllowEnv(value: string | undefined): Array<string> {
  return (value ?? "").split(/[\s,]+/).filter((entry) => entry !== "");
}

function egressGuardDisabled(value: string | undefined): boolean {
  return ["off", "0", "false", "disabled", "no"].includes((value ?? "").trim().toLowerCase());
}

type RequestArgs = ReadonlyArray<unknown>;
type RequestOptions = {
  readonly hostname?: unknown;
  readonly host?: unknown;
  readonly socketPath?: unknown;
  readonly port?: unknown;
  readonly path?: unknown;
  readonly method?: unknown;
};

/** The host an `http(s).request(url?, options?, callback?)` call connects to, or undefined for a unix socket. */
export function requestTargetHost(args: RequestArgs): string | undefined {
  const [first, second] = args;
  const url = typeof first === "string" || first instanceof URL ? new URL(first) : undefined;
  const options = (url ? second : first) as RequestOptions | undefined;
  if (options && typeof options === "object") {
    if (options.socketPath) return undefined;
    if (typeof options.hostname === "string" && options.hostname !== "") return options.hostname;
    if (typeof options.host === "string" && options.host !== "") return options.host;
  }
  return url ? url.hostname : "localhost";
}

/** The method and URL an `http(s).request` call asks for, for the audit log. */
function requestTarget(args: RequestArgs, scheme: string, host: string) {
  const [first, second] = args;
  const url = typeof first === "string" || first instanceof URL ? new URL(first) : undefined;
  const raw = (url ? second : first) as RequestOptions | undefined;
  const options = raw && typeof raw === "object" ? raw : {};
  const port =
    typeof options.port === "number" || typeof options.port === "string"
      ? String(options.port)
      : url?.port || "";
  const path =
    typeof options.path === "string" ? options.path : url ? `${url.pathname}${url.search}` : "/";
  const bracketed = NodeNet.isIPv6(normalizeHost(host)) ? `[${normalizeHost(host)}]` : host;
  return {
    method: typeof options.method === "string" ? options.method : "GET",
    url: `${scheme}://${bracketed}${port === "" ? "" : `:${port}`}${path.startsWith("/") ? path : `/${path}`}`,
  };
}

function originHost(origin: unknown): string | undefined {
  if (origin === undefined || origin === null) return undefined;
  try {
    return new URL(String(origin)).hostname;
  } catch {
    return undefined;
  }
}

type Dispatch = (
  options: { readonly origin?: unknown; readonly path?: unknown; readonly method?: unknown },
  handler: unknown,
) => boolean;
type ComposableDispatcher = {
  readonly dispatch: Dispatch;
  readonly compose: (interceptor: (dispatch: Dispatch) => Dispatch) => ComposableDispatcher;
};
type HttpModule = {
  request: (...args: Array<any>) => any;
  get: (...args: Array<any>) => any;
};

// Node's built-in undici reads slot 1 (Node 24) or 2 (Node 26); npm undici 8 writes both.
const DISPATCHER_SLOTS = [
  Symbol.for("undici.globalDispatcher.1"),
  Symbol.for("undici.globalDispatcher.2"),
];

let activeDeny: ((host: string) => EgressDeniedError | undefined) | undefined;

/** For raw socket callers: the refusal the installed guard gives `host`, or undefined when allowed or unguarded. */
export function egressRefusal(host: string): Error | undefined {
  return activeDeny?.(host);
}

export interface InstallEgressGuardOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly warn?: (message: string) => void;
}

export interface InstalledEgressGuard {
  readonly policy: EgressPolicy;
  readonly uninstall: () => void;
}

/** Installs the guard process-wide. Returns undefined when disabled by `T3CODE_EGRESS_GUARD=off`. */
export function installEgressGuard(
  options: InstallEgressGuardOptions = {},
): InstalledEgressGuard | undefined {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  if (egressGuardDisabled(env[EGRESS_GUARD_ENV])) {
    warn(`[egress-guard] disabled by ${EGRESS_GUARD_ENV}; outbound requests are not checked.`);
    return undefined;
  }
  const policy = makeEgressPolicy([
    ...DEFAULT_EGRESS_ALLOW,
    ...parseEgressAllowEnv(env[EGRESS_ALLOW_ENV]),
  ]);
  const warned = new Set<string>();
  const deny = (host: string) => {
    const normalized = normalizeHost(host);
    if (!warned.has(normalized)) {
      warned.add(normalized);
      warn(
        `[egress-guard] refused outbound request to ${normalized}; ` +
          `set ${EGRESS_ALLOW_ENV}=${normalized} to allow it.`,
      );
    }
    return new EgressDeniedError(normalized);
  };

  const restores: Array<() => void> = [];

  // Touching WebSocket makes Node create its default dispatcher (or the env-proxy one) now.
  void globalThis.WebSocket;
  const globals = globalThis as unknown as Record<symbol, ComposableDispatcher | undefined>;
  for (const slot of DISPATCHER_SLOTS) {
    const base = globals[slot];
    if (!base || typeof base.compose !== "function") continue;
    globals[slot] = base.compose((dispatch) => (dispatchOptions, handler) => {
      const host = originHost(dispatchOptions.origin);
      const allowed = host === undefined || policy.isAllowed(host);
      if (host !== undefined) {
        const origin = String(dispatchOptions.origin).replace(/\/$/, "");
        const path = typeof dispatchOptions.path === "string" ? dispatchOptions.path : "/";
        recordEgress({
          source: "guard",
          decision: allowed ? "allowed" : "refused",
          url: `${origin}${path}`,
          method: typeof dispatchOptions.method === "string" ? dispatchOptions.method : "GET",
        });
      }
      // A thrown error rejects fetch and fails a WebSocket handshake immediately.
      if (host !== undefined && !allowed) throw deny(host);
      return dispatch(dispatchOptions, handler);
    });
    restores.push(() => {
      globals[slot] = base;
    });
  }

  for (const [name, scheme] of [
    ["node:http", "http"],
    ["node:https", "https"],
  ] as const) {
    const module = requireBuiltin(name) as HttpModule;
    const originalRequest = module.request;
    const originalGet = module.get;
    const request = function (this: unknown, ...args: Array<unknown>) {
      const host = requestTargetHost(args);
      if (host === undefined) return originalRequest.apply(this, args);
      const allowed = policy.isAllowed(host);
      try {
        recordEgress({
          source: "guard",
          decision: allowed ? "allowed" : "refused",
          ...requestTarget(args, scheme, host),
        });
      } catch {}
      if (allowed) return originalRequest.apply(this, args);
      return refusedRequest(originalRequest, args, deny(host));
    };
    module.request = request;
    module.get = function (this: unknown, ...args: Array<unknown>) {
      const outgoing = request.apply(this, args);
      outgoing.end();
      return outgoing;
    };
    restores.push(() => {
      module.request = originalRequest;
      module.get = originalGet;
    });
  }
  NodeModule.syncBuiltinESMExports();

  activeDeny = (host) => (policy.isAllowed(host) ? undefined : deny(host));

  return {
    policy,
    uninstall: () => {
      activeDeny = undefined;
      for (const restore of restores.reverse()) restore();
      NodeModule.syncBuiltinESMExports();
    },
  };
}

/** A real ClientRequest whose socket fails at once, so callers get an `error` event, not a throw. */
function refusedRequest(
  originalRequest: HttpModule["request"],
  args: RequestArgs,
  error: EgressDeniedError,
) {
  const [first, second, third] = args;
  const hasUrl = typeof first === "string" || first instanceof URL;
  const options = (hasUrl ? second : first) as object | (() => void) | undefined;
  const callback = typeof options === "function" ? options : hasUrl ? third : second;
  const createConnection = () => {
    const socket = new NodeNet.Socket();
    process.nextTick(() => socket.destroy(error));
    return socket;
  };
  const guardedOptions = {
    ...(typeof options === "object" ? options : {}),
    agent: undefined,
    createConnection,
  };
  return hasUrl
    ? originalRequest(first, guardedOptions, callback)
    : originalRequest(guardedOptions, callback);
}
