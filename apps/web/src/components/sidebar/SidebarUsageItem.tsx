import { useAtomValue } from "@effect/atom-react";
import type { LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react";
import { ChartNoAxesColumnIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import {
  claudeUsageRefreshTargets,
  selectClaudeUsageRings,
  USAGE_RING_WARN_PERCENT,
} from "./sidebarUsageRings.logic";

const SESSION_COLOR = PROVIDER_PRESENTATION.claude.color;
const WEEKLY_COLOR = PROVIDER_PRESENTATION.opencode.color;
const WARN_COLOR = "var(--destructive)";

function ringColor(window: LimitPoolWindow, color: string): string {
  return window.usedPercent >= USAGE_RING_WARN_PERCENT ? WARN_COLOR : color;
}

/** One arc of the gauge: a faint full track with the used share drawn clockwise from 12 o'clock. */
function Ring({
  radius,
  window,
  color,
}: {
  readonly radius: number;
  readonly window: LimitPoolWindow | null;
  readonly color: string;
}) {
  const circumference = 2 * Math.PI * radius;
  const used = window ? Math.max(0, Math.min(100, window.usedPercent)) / 100 : 0;
  return (
    <>
      <circle
        cx={9}
        cy={9}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.2}
        strokeWidth={2}
      />
      {window && used > 0 ? (
        <circle
          cx={9}
          cy={9}
          r={radius}
          fill="none"
          stroke={ringColor(window, color)}
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray={`${used * circumference} ${circumference}`}
          transform="rotate(-90 9 9)"
        />
      ) : null}
    </>
  );
}

function LegendRow({
  label,
  window,
  color,
  now,
}: {
  readonly label: string;
  readonly window: LimitPoolWindow | null;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (!window) return null;
  const nextReset = window.resets[0]?.at;
  const used = gt("{label} {percent}% used", { label, percent: window.usedPercent });
  return (
    <span className="flex items-center gap-2 tabular-nums">
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: ringColor(window, color) }}
      />
      <span>
        {nextReset !== undefined
          ? gt("{used} · resets {time}", {
              used,
              time: formatUpcomingTimestamp(
                new Date(nextReset).toISOString(),
                timestampFormat,
                now,
              ),
            })
          : used}
      </span>
    </span>
  );
}

const MINUTE = 60_000;

// When each Claude instance was last asked to re-read usage. In memory only,
// shared across mounts so remounting the sidebar does not re-probe.
const lastUsageRefreshAt = new Map<string, number>();

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer keeps reset times current while mounted
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), MINUTE);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * The footer's Usage button: session and weekly Claude rings whose hover popup is the whole view.
 * Opening it forces a fresh read (at most every 30s per instance), since background checks pause
 * while T3 is unfocused. Without limits it is the plain chart icon that opens the Usage page.
 */
export function SidebarUsageItem({ onClick }: { readonly onClick: () => void }) {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  // Limits arrive through the presentation stream; the minute clock only keeps
  // the reset times and pooling honest between updates.
  const now = useMinuteClock();
  const rings = selectClaudeUsageRings(presentations, now);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(0);

  const refreshUsage = () => {
    const startedAt = Date.now();
    for (const target of claudeUsageRefreshTargets(presentations, lastUsageRefreshAt, startedAt)) {
      lastUsageRefreshAt.set(target.key, startedAt);
      setRefreshing((count) => count + 1);
      void refreshProviders({
        environmentId: target.environmentId,
        input: { instanceId: target.instanceId, refreshUsage: true },
      }).finally(() => setRefreshing((count) => count - 1));
    }
  };
  const label = rings
    ? [
        gt("Usage"),
        rings.session ? gt("session {percent}%", { percent: rings.session.usedPercent }) : null,
        rings.weekly ? gt("weekly {percent}%", { percent: rings.weekly.usedPercent }) : null,
      ]
        .filter(Boolean)
        .join(", ")
    : gt("Usage");

  return (
    <SidebarMenuItem className="shrink-0">
      <Tooltip
        onOpenChange={(open) => {
          if (open && rings) refreshUsage();
        }}
      >
        <TooltipTrigger
          render={
            <SidebarMenuButton aria-label={label} onClick={rings ? undefined : onClick} size="icon">
              {rings ? (
                <svg viewBox="0 0 18 18" className="size-[18px]" aria-hidden>
                  <Ring radius={8} window={rings.session} color={SESSION_COLOR} />
                  <Ring radius={4.5} window={rings.weekly} color={WEEKLY_COLOR} />
                </svg>
              ) : (
                <ChartNoAxesColumnIcon />
              )}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="top">
          {rings ? (
            <span className="flex flex-col gap-1">
              <span className="flex items-center gap-2 font-medium">
                <T>Claude usage</T>
                {refreshing > 0 ? <Spinner size="xs" tone="muted" /> : null}
              </span>
              <LegendRow
                label={gt("Session")}
                window={rings.session}
                color={SESSION_COLOR}
                now={now}
              />
              <LegendRow
                label={gt("Weekly")}
                window={rings.weekly}
                color={WEEKLY_COLOR}
                now={now}
              />
            </span>
          ) : (
            gt("Usage")
          )}
        </TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}
