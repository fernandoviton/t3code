import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  usageRefreshTargets,
  selectUsageRings,
  USAGE_HOVER_REFRESH_MS,
} from "./sidebarUsageRings.logic";

const now = Date.parse("2026-10-16T12:00:00.000Z");

const session: ServerProviderUsageWindow = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 19,
  windowDurationMins: 300,
  resetsAt: "2026-10-16T15:00:00.000Z",
};
const weekly: ServerProviderUsageWindow = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 8,
  windowDurationMins: 10080,
  resetsAt: "2026-10-22T10:00:00.000Z",
};
const weeklyOpus: ServerProviderUsageWindow = {
  ...weekly,
  id: "seven_day_opus",
  label: "Weekly (Opus)",
  usedPercent: 50,
};

function provider(
  driver: string,
  windows: readonly ServerProviderUsageWindow[] | null,
  { checkedAt = "2026-10-16T11:00:00.000Z", email }: { checkedAt?: string; email?: string } = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", ...(email ? { email } : {}) },
    checkedAt: "2026-10-16T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(windows ? { usageLimits: { checkedAt, windows } } : {}),
  };
}

function presentations(...environments: (readonly ServerProvider[])[]): LimitPresentations {
  return new Map(
    environments.map((providers, index) => [
      EnvironmentId.make(`env-${index}`),
      { entry: { target: { label: `Env ${index}` } }, serverConfig: { providers } },
    ]),
  );
}

describe("selectUsageRings", () => {
  it("reads Claude's session and all-models weekly windows", () => {
    const [rings] = selectUsageRings(
      presentations([provider("claudeAgent", [session, weeklyOpus, weekly])]),
      now,
    );
    expect(rings?.session?.usedPercent).toBe(19);
    expect(rings?.weekly?.id).toBe("seven_day");
    expect(rings?.weekly?.usedPercent).toBe(8);
  });

  it("pools each driver separately and always lists Claude before Codex", () => {
    const rings = selectUsageRings(
      presentations(
        [
          provider("codex", [
            { ...session, id: "primary", usedPercent: 30 },
            { ...weekly, id: "secondary", usedPercent: 40 },
          ]),
        ],
        [provider("claudeAgent", [session, weekly])],
        [provider("codex", [{ ...weekly, id: "primary", usedPercent: 60 }])],
      ),
      now,
    );
    expect(
      rings.map(({ driver, session, weekly }) => [
        driver,
        session?.usedPercent,
        weekly?.usedPercent,
      ]),
    ).toEqual([
      ["claudeAgent", 19, 8],
      ["codex", 30, 50],
    ]);
  });

  it("returns Codex alone when only Codex has a session or weekly window", () => {
    const [rings] = selectUsageRings(
      presentations([
        provider("claudeAgent", []),
        provider("codex", [{ ...weekly, id: "primary" }]),
      ]),
      now,
    );
    expect(rings).toMatchObject({ driver: "codex", session: null, weekly: { usedPercent: 8 } });
  });

  it("omits missing limits, monthly-only Codex and other drivers", () => {
    expect(
      selectUsageRings(
        presentations([
          provider("claudeAgent", null),
          provider("codex", [
            { ...weekly, id: "primary", kind: "monthly", windowDurationMins: 43_200 },
          ]),
          provider("cursor", [session]),
        ]),
        now,
      ),
    ).toEqual([]);
  });

  it("keeps whichever window is present", () => {
    const [rings] = selectUsageRings(presentations([provider("claudeAgent", [weekly])]), now);
    expect(rings?.session).toBeNull();
    expect(rings?.weekly?.usedPercent).toBe(8);
  });
});

describe("usageRefreshTargets", () => {
  const environment = (phase: string, providers: readonly ServerProvider[]) => ({
    connection: { phase },
    serverConfig: { providers },
  });
  const connected = new Map([
    [
      EnvironmentId.make("local"),
      environment("connected", [
        provider("claudeAgent", [session]),
        provider("codex", null),
        provider("cursor", [session]),
        {
          ...provider("codex", null),
          instanceId: ProviderInstanceId.make("disabled"),
          enabled: false,
        },
        {
          ...provider("claudeAgent", null),
          instanceId: ProviderInstanceId.make("uninstalled"),
          installed: false,
        },
        {
          ...provider("codex", null),
          instanceId: ProviderInstanceId.make("unavailable"),
          availability: "unavailable",
        },
      ]),
    ],
    [
      EnvironmentId.make("remote"),
      environment("disconnected", [provider("claudeAgent", [session])]),
    ],
  ]);

  it("targets eligible Claude and Codex instances even when usage readings are missing", () => {
    expect(usageRefreshTargets(connected, new Map(), now)).toEqual([
      {
        key: "local:claudeAgent",
        environmentId: EnvironmentId.make("local"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
      },
      {
        key: "local:codex",
        environmentId: EnvironmentId.make("local"),
        instanceId: ProviderInstanceId.make("codex"),
      },
    ]);
  });

  it("skips an instance refreshed within the window", () => {
    const recent = new Map([["local:claudeAgent", now - USAGE_HOVER_REFRESH_MS + 1]]);
    expect(usageRefreshTargets(connected, recent, now).map(({ key }) => key)).toEqual([
      "local:codex",
    ]);
    const stale = new Map([["local:claudeAgent", now - USAGE_HOVER_REFRESH_MS]]);
    expect(usageRefreshTargets(connected, stale, now)).toHaveLength(2);
  });
});
