import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

// A non-semver installed version counts any other release as an update.
const isNewer = (candidate: string, current: string) =>
  parseSemver(candidate) && parseSemver(current)
    ? compareSemverVersions(candidate, current) > 0
    : candidate !== current;

/**
 * Picks the release a managed installation's `start` downloads: T3 Code's pinned
 * release, for a fresh install or one older than it. Null means nothing newer is
 * known, so `start` re-checks the installed runtime instead of downgrading it.
 */
export function selectManagedRelease<Release extends { readonly version: string }>(
  installedVersion: string | null,
  pinned: Release | null,
): Release | null {
  if (installedVersion === null) return pinned;
  return pinned && isNewer(pinned.version, installedVersion) ? pinned : null;
}
