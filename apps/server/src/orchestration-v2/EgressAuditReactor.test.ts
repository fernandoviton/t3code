import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EgressAuditEvent } from "../egressAudit.ts";
import { agentToolEgressEvent, makeAgentToolAuditor } from "./EgressAuditReactor.ts";

const base = {
  id: "item-1",
  threadId: "thread-1",
  status: "inProgress",
  nativeItemRef: { driver: "claudeAgent", nativeId: "toolu_1", strength: "strong" },
};
const item = (fields: Record<string, unknown>) =>
  ({ ...base, ...fields }) as unknown as OrchestrationV2TurnItem;

describe("agentToolEgressEvent", () => {
  it("records shell commands that can reach the network", () => {
    for (const command of [
      "curl -s https://example.com/x",
      "cd repo && git push origin main",
      "git -C /tmp/x fetch --all",
      "ssh build@host.test uptime",
      "python3 -c 'import urllib.request; urllib.request.urlopen(\"http://a.test\")'",
      "npm install left-pad",
      "wget -qO- example.org",
    ]) {
      expect(
        agentToolEgressEvent(item({ type: "command_execution", input: command })),
        command,
      ).toMatchObject({
        source: "agent-tool",
        decision: "observed",
        tool: "shell",
        command,
        threadId: "thread-1",
        provider: "claudeAgent",
      });
    }
    expect(
      agentToolEgressEvent(
        item({ type: "command_execution", input: "curl -s https://example.com/x" }),
      ),
    ).toMatchObject({ url: "https://example.com/x" });
  });

  it("ignores local shell commands", () => {
    for (const command of ["ls -la", "git status", "git log --oneline -5", "cat README.md", ""]) {
      expect(
        agentToolEgressEvent(item({ type: "command_execution", input: command })),
        command,
      ).toBeUndefined();
    }
  });

  it("records web fetches and searches", () => {
    expect(
      agentToolEgressEvent(item({ type: "web_search", patterns: ["https://docs.test/page?q=1"] })),
    ).toMatchObject({ tool: "web_fetch", url: "https://docs.test/page?q=1" });
    expect(
      agentToolEgressEvent(item({ type: "web_search", patterns: ["effect layer docs"] })),
    ).toMatchObject({ tool: "web_search", search: "effect layer docs" });
    expect(agentToolEgressEvent(item({ type: "web_search" }))).toBeUndefined();
  });

  it("records browsing and fetching MCP tools with their URL", () => {
    expect(
      agentToolEgressEvent(
        item({
          type: "dynamic_tool",
          toolName: "mcp__playwright__browser_navigate",
          input: { url: "https://shop.test/" },
        }),
      ),
    ).toMatchObject({ tool: "mcp__playwright__browser_navigate", url: "https://shop.test/" });
    expect(
      agentToolEgressEvent(
        item({ type: "dynamic_tool", toolName: "fetch.fetch", input: { uri: "http://a.test/" } }),
      ),
    ).toMatchObject({ tool: "fetch.fetch", url: "http://a.test/" });
    expect(
      agentToolEgressEvent(
        item({ type: "dynamic_tool", toolName: "docs.lookup", input: { link: "https://b.test/" } }),
      ),
    ).toMatchObject({ tool: "docs.lookup", url: "https://b.test/" });
    expect(
      agentToolEgressEvent(
        item({
          type: "dynamic_tool",
          toolName: "mcp__playwright__browser_click",
          input: { ref: "e1" },
        }),
      ),
    ).toBeUndefined();
    expect(
      agentToolEgressEvent(
        item({ type: "dynamic_tool", toolName: "TodoWrite", input: { todos: [] } }),
      ),
    ).toBeUndefined();
  });
});

describe("makeAgentToolAuditor", () => {
  it("records each item once, when its input first shows up", () => {
    const recorded: Array<EgressAuditEvent> = [];
    const audit = makeAgentToolAuditor((event) => recorded.push(event), 2);
    const update = (fields: Record<string, unknown>) =>
      audit({ type: "turn-item.updated", payload: item(fields) } as never);
    update({ type: "command_execution", input: "" });
    update({ type: "command_execution", input: "curl https://a.test" });
    update({ type: "command_execution", input: "curl https://a.test", status: "completed" });
    update({ id: "item-2", type: "command_execution", input: "curl https://b.test" });
    update({ id: "item-3", type: "command_execution", input: "curl https://c.test" });
    audit({ type: "message.updated", payload: {} } as never);
    expect(recorded.map((event) => event.url)).toEqual([
      "https://a.test",
      "https://b.test",
      "https://c.test",
    ]);
  });
});
