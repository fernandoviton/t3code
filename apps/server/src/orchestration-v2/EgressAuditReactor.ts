import type { OrchestrationV2DomainEvent, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { type EgressAuditEvent, recordEgress } from "../egressAudit.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";

// What agents asked for, from the provider-agnostic turn items: shell commands that can reach
// the network, web fetches and searches, and fetching or browsing tools. Not proof of traffic.

// A tool name after a separator, path (`/usr/bin/curl`, `C:\tools\curl.exe`) or quote.
const tool = (names: string) =>
  new RegExp(
    String.raw`(?:^|[\s;&|(\x60$'"/\\])(?:sudo\s+)?(?:${names})(?:\.exe)?(?=[\s;&|)'"]|$)`,
    "i",
  );
const NETWORK_TOOLS = tool(
  "curl|wget|ssh|scp|sftp|rsync|nc|ncat|netcat|socat|telnet|ftp|lftp|aria2c|nmap|websocat|grpcurl|gh|npx|pnpx|bunx|uvx|pipx|cargo|gem|brew|apt|apt-get|docker|podman|kubectl|helm|aws|gcloud|az|tailscale|httpie?|xh|ping|dig|nslookup|traceroute|openssl|playwright|iwr|irm",
);
const PACKAGE_DOWNLOADS =
  /(?:^|[\s;&|(/\\])(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:install|i|add|ci|update|upgrade|up|publish|view|info|show|login|adduser|dlx|create|outdated|audit|fetch|exec|x)\b|(?:^|[\s;&|(/\\])(?:pip3?|uv\s+pip|python3?\s+-m\s+pip)\s+(?:install|download|index)\b|(?:^|[\s;&|(/\\])uv\s+(?:add|sync|lock|tool\s+install)\b|(?:^|[\s;&|(/\\])go\s+(?:get|install|mod\s+download)\b/i;
const POWERSHELL_WEB =
  /\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|Net\.WebClient|System\.Net\.Http|Net\.Sockets)\b/i;
const RAW_SOCKET_PATH = /\/dev\/(?:tcp|udp)\//;
const INTERPRETER_ONE_LINER =
  /(?:^|[\s;&|(/\\])(?:python[\d.]*|node|perl|ruby|deno)(?:\.exe)?\s+(?:[^\s|;&]+\s+)*?-[a-zA-Z]*[ce]\b/;
const NETWORK_CODE =
  /\b(?:socket|urlopen|urllib|requests\.|https?\b|fetch\(|net\.connect|XMLHttpRequest|LWP|Net::HTTP|open-uri|WebSocket)/i;
const GIT_REMOTE =
  /\bgit(?:\.exe)?(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(?:push|pull|fetch|clone|ls-remote|remote|submodule)\b/;
const URL_IN_TEXT = /\b(?:https?|wss?|ftp):\/\/[^\s'"`<>)\\]+/i;
const FETCHING_TOOL_NAME =
  /(navigate|fetch|goto|open_?url|download|scrape|crawl|web_?search|http_?request)/i;
const URL_FIELDS = ["url", "uri", "href", "link", "target_url", "targetUrl", "endpoint"];

const looksNetworked = (command: string) =>
  NETWORK_TOOLS.test(command) ||
  PACKAGE_DOWNLOADS.test(command) ||
  POWERSHELL_WEB.test(command) ||
  RAW_SOCKET_PATH.test(command) ||
  GIT_REMOTE.test(command) ||
  (INTERPRETER_ONE_LINER.test(command) && NETWORK_CODE.test(command));

function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    return ["http:", "https:", "ws:", "wss:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const firstUrl = (text: string) => URL_IN_TEXT.exec(text)?.[0];

function urlInput(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const field of URL_FIELDS) {
    const url = webUrl(record[field]);
    if (url !== undefined) return url;
  }
  for (const value of Object.values(record)) {
    const url = webUrl(value);
    if (url !== undefined) return url;
  }
  return undefined;
}

function searchInput(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const query = (input as Record<string, unknown>).query;
  return typeof query === "string" && query.trim() !== "" ? query.trim() : undefined;
}

/** The audit record for a turn item, or undefined when it is not a network-capable tool call. */
export function agentToolEgressEvent(item: OrchestrationV2TurnItem): EgressAuditEvent | undefined {
  const context = {
    source: "agent-tool",
    decision: "observed",
    threadId: item.threadId,
    ...(item.nativeItemRef?.driver ? { provider: item.nativeItemRef.driver } : {}),
  } as const;
  switch (item.type) {
    case "command_execution": {
      const command = item.input.trim();
      if (command === "") return undefined;
      const url = firstUrl(command);
      if (!url && !looksNetworked(command)) return undefined;
      return { ...context, tool: "shell", command, ...(url ? { url } : {}) };
    }
    case "web_search": {
      const pattern = item.patterns?.find((entry) => entry.trim() !== "")?.trim();
      if (pattern === undefined) return undefined;
      return /^(?:https?|wss?):\/\//i.test(pattern)
        ? { ...context, tool: "web_fetch", url: pattern }
        : { ...context, tool: "web_search", search: pattern };
    }
    case "dynamic_tool": {
      const toolName = item.toolName ?? "unknown";
      const url = urlInput(item.input);
      if (url === undefined && !FETCHING_TOOL_NAME.test(toolName)) return undefined;
      const search = searchInput(item.input);
      if (url === undefined && search === undefined) return undefined;
      return {
        ...context,
        tool: toolName,
        ...(url === undefined ? {} : { url }),
        ...(search === undefined ? {} : { search }),
      };
    }
    default:
      return undefined;
  }
}

/** Records each turn item once, the first time it carries something to record. */
export function makeAgentToolAuditor(
  record: (event: EgressAuditEvent) => void,
  rememberedItems = 10_000,
) {
  const seen = new Set<string>();
  return (event: OrchestrationV2DomainEvent) => {
    // One malformed item must not end auditing for the rest of the run.
    try {
      if (event.type !== "turn-item.updated") return;
      const item = event.payload;
      if (seen.has(item.id)) return;
      const audit = agentToolEgressEvent(item);
      if (audit === undefined) return;
      seen.add(item.id);
      if (seen.size > rememberedItems) seen.delete(seen.values().next().value!);
      record(audit);
    } catch {}
  };
}

const resubscribeBackoff = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

/** Audits `events` until interrupted, resubscribing with backoff if the stream fails. */
export const auditAgentToolEvents = <E>(
  events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  record: (event: EgressAuditEvent) => void,
) => {
  const audit = makeAgentToolAuditor(record);
  return Stream.runForEach(events, (event) => Effect.sync(() => audit(event))).pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("egress audit of agent tool calls failed; resubscribing", { cause }),
    ),
    Effect.retry(resubscribeBackoff),
  );
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(auditAgentToolEvents(engine.streamDomainEvents, recordEgress));
  }),
);
