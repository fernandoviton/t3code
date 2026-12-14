/** Accepts image URLs supplied by a trusted provider event. */
function explicitFaviconUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || rawUrl.length > 4096) return null;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "data:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/**
 * Only an icon the provider supplied. Never derived from the page itself: fetching
 * `<origin>/favicon.ico` would contact every site a tool visited.
 */
export function toolActivityFaviconUrl(
  icon: {
    readonly pageUrl: string;
    readonly faviconUrl?: string | undefined;
    readonly faviconUrlDark?: string | undefined;
  },
  appearance: "light" | "dark",
): string | null {
  if (appearance === "dark") {
    return explicitFaviconUrl(icon.faviconUrlDark) ?? explicitFaviconUrl(icon.faviconUrl);
  }
  return explicitFaviconUrl(icon.faviconUrl);
}
