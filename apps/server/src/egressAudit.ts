// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off -- Fed from the egress guard, which runs before the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

// Append-only NDJSON record of outbound operations, one file per UTC day. Never throws into
// callers: records queue in memory and are written in batches; write failures warn once.

export type EgressAuditSource =
  | "guard"
  | "html-render-proxy"
  | "preview-browser"
  | "agent-tool"
  | "child-process";
export type EgressAuditDecision = "allowed" | "refused" | "observed";

export interface EgressAuditEvent {
  readonly source: EgressAuditSource;
  readonly decision: EgressAuditDecision;
  /** Parsed into scheme, host, port, path and query; credentials are dropped. */
  readonly url?: string;
  readonly scheme?: string;
  readonly host?: string;
  readonly port?: number;
  readonly method?: string;
  /** May carry a query string, which is split off like a URL's. */
  readonly path?: string;
  readonly threadId?: string;
  readonly provider?: string;
  readonly tool?: string;
  readonly command?: string;
  readonly search?: string;
  readonly cwd?: string;
  readonly reason?: string;
}

export interface EgressAuditRecord {
  readonly time: string;
  readonly source: EgressAuditSource;
  readonly decision: EgressAuditDecision;
  readonly scheme?: string;
  readonly host?: string;
  readonly port?: number;
  readonly method?: string;
  readonly path?: string;
  readonly query?: string;
  readonly queryLength?: number;
  readonly threadId?: string;
  readonly provider?: string;
  readonly tool?: string;
  readonly command?: string;
  readonly commandLength?: number;
  readonly search?: string;
  readonly cwd?: string;
  readonly reason?: string;
}

const EGRESS_LOG_DAYS_ENV = "T3CODE_EGRESS_LOG_DAYS";
const EGRESS_LOG_MAX_MB_ENV = "T3CODE_EGRESS_LOG_MAX_MB";
const DEFAULT_DAYS = 365;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const MAX_QUERY = 256;
const MAX_PATH = 512;
const MAX_COMMAND = 512;
const MAX_SEARCH = 256;
const MAX_PENDING = 2_000;
const DAY_FILE = /^egress-(\d{4}-\d{2}-\d{2})\.ndjson$/;
const DEFAULT_PORTS: Record<string, number> = { http: 80, ws: 80, https: 443, wss: 443 };

/** Lowercases and strips IPv6 brackets, a trailing dot, and an IPv4-mapped IPv6 prefix. */
export function normalizeHost(host: string): string {
  let normalized = host.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1);
  if (normalized.endsWith(".")) normalized = normalized.slice(0, -1);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  return mapped ? mapped[1]! : normalized;
}

const LOOPBACK = new NodeNet.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  const family = NodeNet.isIP(normalized);
  return family !== 0 && LOOPBACK.check(normalized, family === 6 ? "ipv6" : "ipv4");
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1***@"],
  [/(authorization:\s*(?:bearer|basic|token)?\s*)[^\s'"]+/gi, "$1***"],
  [/\b(bearer\s+)[\w.~+/=-]{8,}/gi, "$1***"],
  [/((?:^|\s)(?:-u|--user)[\s=]+[^\s:'"]+:)[^\s'"]+/g, "$1***"],
  [
    /([?&;\s](?:access_token|token|api_?key|key|secret|password|passwd|pwd|sig|signature|auth)=)[^&\s'"]+/gi,
    "$1***",
  ],
  [
    /\b(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|sk-ant-|sk-|xox[abprs]-|glpat-|AKIA)[\w-]{8,}/g,
    "$1***",
  ],
];

/** Drops URL credentials, auth headers, token-like query values and well-known key prefixes. */
export function redactSecrets(text: string): string {
  let redacted = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

function splitTarget(event: EgressAuditEvent) {
  let scheme = event.scheme?.replace(/:$/, "").toLowerCase();
  let host = event.host;
  let port = event.port;
  let path = event.path;
  if (event.url !== undefined) {
    try {
      const url = new URL(event.url);
      scheme = url.protocol.replace(/:$/, "");
      host = url.hostname;
      port = url.port === "" ? DEFAULT_PORTS[scheme] : Number(url.port);
      path = `${url.pathname}${url.search}`;
    } catch {
      path = event.url;
    }
  }
  const queryAt = path?.indexOf("?") ?? -1;
  const query = queryAt === -1 ? undefined : path!.slice(queryAt + 1);
  return {
    scheme,
    host: host === undefined ? undefined : normalizeHost(host),
    port,
    path: queryAt === -1 ? path : path!.slice(0, queryAt),
    query,
  };
}

export function toEgressAuditRecord(event: EgressAuditEvent, now: Date): EgressAuditRecord {
  const target = splitTarget(event);
  const command = event.command === undefined ? undefined : redactSecrets(event.command);
  const query = target.query === undefined || target.query === "" ? undefined : target.query;
  const record: Record<string, unknown> = {
    time: now.toISOString(),
    source: event.source,
    decision: event.decision,
    scheme: target.scheme,
    host: target.host,
    port: target.port,
    method: event.method?.toUpperCase(),
    path: target.path === undefined ? undefined : clip(redactSecrets(target.path), MAX_PATH),
    query: query === undefined ? undefined : clip(redactSecrets(`?${query}`).slice(1), MAX_QUERY),
    queryLength: query?.length,
    threadId: event.threadId,
    provider: event.provider,
    tool: event.tool,
    command: command === undefined ? undefined : clip(command, MAX_COMMAND),
    commandLength:
      command !== undefined && command.length > MAX_COMMAND ? command.length : undefined,
    search: event.search === undefined ? undefined : clip(redactSecrets(event.search), MAX_SEARCH),
    cwd: event.cwd,
    reason: event.reason,
  };
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return record as unknown as EgressAuditRecord;
}

/** A request the server-driven preview browser made; it connects directly, so this only observes. */
export function previewRequestEgressEvent(input: {
  readonly url: string;
  readonly method: string;
  readonly threadId: string;
  readonly navigation: boolean;
}): EgressAuditEvent | undefined {
  if (!/^(?:https?|wss?|ftp):/i.test(input.url)) return undefined;
  return {
    source: "preview-browser",
    decision: "observed",
    url: input.url,
    method: input.method,
    threadId: input.threadId,
    tool: input.navigation ? "navigate" : "request",
  };
}

interface AuditState {
  now: () => Date;
  directory: string | undefined;
  disabled: boolean;
  days: number;
  maxBytes: number;
  warn: (message: string) => void;
  warned: boolean;
  pending: Array<{ readonly day: string; readonly line: string }>;
  flushScheduled: boolean;
  chain: Promise<void>;
  prunedDay: string | undefined;
  daySizes: Map<string, number>;
  fullDays: Set<string>;
}

const freshState = (now: () => Date = () => new Date()): AuditState => ({
  now,
  directory: undefined,
  disabled: false,
  days: DEFAULT_DAYS,
  maxBytes: DEFAULT_MAX_BYTES,
  warn: (message) => console.warn(message),
  warned: false,
  pending: [],
  flushScheduled: false,
  chain: Promise.resolve(),
  prunedDay: undefined,
  daySizes: new Map(),
  fullDays: new Set(),
});

let state = freshState();

/** Drops queued records and configuration; for tests. */
export function resetEgressAudit(now?: () => Date): void {
  state = freshState(now);
}

function warnOnce(message: string) {
  if (state.warned) return;
  state.warned = true;
  try {
    state.warn(`[egress-audit] ${message}`);
  } catch {}
}

/** Queues one record. Loopback traffic is not egress, so only its refusals are kept. */
export function recordEgress(event: EgressAuditEvent): void {
  try {
    if (state.disabled) return;
    const record = toEgressAuditRecord(event, state.now());
    if (event.decision !== "refused" && record.host !== undefined && isLoopbackHost(record.host)) {
      return;
    }
    state.pending.push({ day: record.time.slice(0, 10), line: `${JSON.stringify(record)}\n` });
    if (state.pending.length > MAX_PENDING) state.pending.shift();
    scheduleFlush();
  } catch {}
}

function scheduleFlush() {
  if (state.directory === undefined || state.flushScheduled) return;
  state.flushScheduled = true;
  setImmediate(() => {
    state.flushScheduled = false;
    void flushEgressAudit();
  });
}

/** Writes everything queued so far. Resolves once written; never rejects. */
export function flushEgressAudit(): Promise<void> {
  const current = state;
  const run = async () => {
    const directory = current.directory;
    if (directory === undefined || current.disabled) return;
    const batch = current.pending.splice(0);
    if (batch.length === 0) return;
    const byDay = new Map<string, string>();
    for (const { day, line } of batch) byDay.set(day, (byDay.get(day) ?? "") + line);
    for (const [day, text] of byDay) {
      if (current.prunedDay !== day) {
        current.prunedDay = day;
        await prune(current, directory, day);
      }
      const file = NodePath.join(directory, `egress-${day}.ndjson`);
      const size =
        current.daySizes.get(day) ??
        (await NodeFS.promises.stat(file).then(
          (stat) => stat.size,
          () => 0,
        ));
      const bytes = Buffer.byteLength(text);
      if (size + bytes > current.maxBytes) {
        if (!current.fullDays.has(day)) {
          current.fullDays.add(day);
          current.warn(
            `[egress-audit] ${file} reached its size cap; dropping records until tomorrow.`,
          );
        }
        continue;
      }
      await NodeFS.promises.appendFile(file, text, { mode: 0o600 });
      current.daySizes.set(day, size + bytes);
    }
  };
  current.chain = current.chain.then(run).catch((error: unknown) => {
    if (state === current) {
      warnOnce(
        `could not write the egress audit log: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
  return current.chain;
}

async function prune(current: AuditState, directory: string, today: string) {
  const cutoff = new Date(`${today}T00:00:00.000Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - current.days);
  const cutoffDay = cutoff.toISOString().slice(0, 10);
  const files: Array<{ readonly day: string; readonly path: string; readonly size: number }> = [];
  for (const name of await NodeFS.promises.readdir(directory)) {
    const day = DAY_FILE.exec(name)?.[1];
    if (day === undefined) continue;
    const path = NodePath.join(directory, name);
    if (day < cutoffDay) {
      await NodeFS.promises.rm(path, { force: true });
      continue;
    }
    files.push({ day, path, size: (await NodeFS.promises.stat(path)).size });
  }
  files.sort((a, b) => a.day.localeCompare(b.day));
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    if (total <= current.maxBytes || file.day === today) break;
    await NodeFS.promises.rm(file.path, { force: true });
    total -= file.size;
  }
}

export interface ConfigureEgressAuditOptions {
  readonly directory: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly warn?: (message: string) => void;
  readonly now?: () => Date;
  readonly maxBytes?: number;
}

/** Points the log at `directory` (created 0700) and writes what was queued before. */
export function configureEgressAudit(options: ConfigureEgressAuditOptions): void {
  try {
    if (options.warn) state.warn = options.warn;
    if (options.now) state.now = options.now;
    const maxMb = Number.parseInt(options.env[EGRESS_LOG_MAX_MB_ENV] ?? "", 10);
    state.maxBytes =
      options.maxBytes ??
      (Number.isFinite(maxMb) && maxMb > 0 ? maxMb * 1024 * 1024 : DEFAULT_MAX_BYTES);
    const days = Number.parseInt(options.env[EGRESS_LOG_DAYS_ENV] ?? "", 10);
    state.days = Number.isFinite(days) && days >= 0 ? days : DEFAULT_DAYS;
    if (state.days === 0) {
      state.disabled = true;
      state.pending = [];
      return;
    }
    try {
      NodeFS.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      warnOnce(
        `could not create the egress audit log folder: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    state.directory = options.directory;
    scheduleFlush();
  } catch {}
}
