import type { OrchestrationV2DomainEvent, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { type EgressAuditEvent, recordEgress } from "../egressAudit.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";

// What agents asked for, from the provider-agnostic turn items: shell commands that can reach
// the network, web fetches and searches, and fetching or browsing tools. Not proof of traffic.

const NETWORK_TOOLS =
  /(?:^|[\s;&|(`$'"])(?:sudo\s+)?(?:curl|wget|ssh|scp|sftp|rsync|nc|ncat|netcat|socat|telnet|ftp|gh|npm|npx|pnpm|yarn|bunx?|pip3?|pipx|uvx?|cargo|gem|brew|apt|apt-get|docker|podman|kubectl|helm|aws|gcloud|az|tailscale|httpie?|xh|ping|dig|nslookup|traceroute|openssl|playwright)(?=[\s;&|)]|$)/;
const GIT_REMOTE =
  /\bgit(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(?:push|pull|fetch|clone|ls-remote|remote|submodule)\b/;
const URL_IN_TEXT = /\b(?:https?|wss?|ftp):\/\/[^\s'"`<>)\\]+/i;
const FETCHING_TOOL_NAME =
  /(navigate|fetch|goto|open_?url|download|scrape|crawl|web_?search|http_?request)/i;
const URL_FIELDS = ["url", "uri", "href", "link", "target_url", "targetUrl", "endpoint"];

const firstUrl = (text: string) => URL_IN_TEXT.exec(text)?.[0];

function urlInput(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const field of URL_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && /^(?:https?|wss?):\/\//i.test(value.trim())) {
      return value.trim();
    }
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
      if (!url && !NETWORK_TOOLS.test(command) && !GIT_REMOTE.test(command)) return undefined;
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
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    if (seen.has(item.id)) return;
    const audit = agentToolEgressEvent(item);
    if (audit === undefined) return;
    seen.add(item.id);
    if (seen.size > rememberedItems) seen.delete(seen.values().next().value!);
    record(audit);
  };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const audit = makeAgentToolAuditor(recordEgress);
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => Effect.sync(() => audit(event))).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("egress audit of agent tool calls stopped", { cause }),
        ),
      ),
    );
  }),
);
