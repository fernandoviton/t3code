import {
  isProviderAvailable,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";

const USAGE_RING_DRIVERS = ["claudeAgent", "codex"] as const;

export interface SidebarUsageRings {
  readonly driver: (typeof USAGE_RING_DRIVERS)[number];
  readonly session: LimitPoolWindow | null;
  readonly weekly: LimitPoolWindow | null;
}

/** At or above this share used, a ring switches to the warning colour. */
export const USAGE_RING_WARN_PERCENT = 90;

export function selectUsageRings(
  presentations: LimitPresentations,
  now: number,
): readonly SidebarUsageRings[] {
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const rings: SidebarUsageRings[] = [];
  for (const driver of USAGE_RING_DRIVERS) {
    const pool = pools.find((candidate) => candidate.driver === driver);
    if (!pool) continue;
    const session = pool.windows.find((window) => window.kind === "session") ?? null;
    // Claude reports model-specific weekly windows alongside the all-models allowance.
    const allModelsWeekly =
      driver === "claudeAgent"
        ? pool.windows.find((window) => window.kind === "weekly" && window.id === "seven_day")
        : undefined;
    const weekly =
      allModelsWeekly ?? pool.windows.find((window) => window.kind === "weekly") ?? null;
    if (session || weekly) rings.push({ driver, session, weekly });
  }
  return rings;
}

export const USAGE_HOVER_REFRESH_MS = 30_000;

export interface UsageRefreshTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}

/**
 * Eligible instances on connected environments, including those without usage readings.
 */
export function usageRefreshTargets(
  presentations: UsageRefreshPresentations,
  lastRefreshAt: ReadonlyMap<string, number>,
  now: number,
): readonly UsageRefreshTarget[] {
  const targets: UsageRefreshTarget[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (
        (provider.driver !== "claudeAgent" && provider.driver !== "codex") ||
        !provider.enabled ||
        !provider.installed ||
        !isProviderAvailable(provider)
      )
        continue;
      const key = `${environmentId}:${provider.instanceId}`;
      if (now - (lastRefreshAt.get(key) ?? -Infinity) < USAGE_HOVER_REFRESH_MS) continue;
      targets.push({ key, environmentId, instanceId: provider.instanceId });
    }
  }
  return targets;
}

type UsageRefreshPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly connection: { readonly phase: string };
    readonly serverConfig: { readonly providers?: readonly ServerProvider[] | undefined } | null;
  }
>;
