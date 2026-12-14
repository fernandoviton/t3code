import { describe, expect, it } from "@effect/vitest";

import { toolActivityFaviconUrl } from "./favicon.ts";

describe("toolActivityFaviconUrl", () => {
  it("never derives a favicon from the visited page", () => {
    expect(toolActivityFaviconUrl({ pageUrl: "https://example.com/docs/page?q=1" }, "light")).toBe(
      null,
    );
    expect(toolActivityFaviconUrl({ pageUrl: "https://github.com/pingdotgg/t3code" }, "dark")).toBe(
      null,
    );
  });

  it("accepts provider-supplied image URLs but rejects extension URLs", () => {
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "https://example.com/icon.png" },
        "light",
      ),
    ).toBe("https://example.com/icon.png");
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "chrome-extension://example/_favicon/" },
        "light",
      ),
    ).toBe(null);
  });

  it("prefers the dark icon in dark mode and falls back to the light one", () => {
    const icon = {
      pageUrl: "https://example.com",
      faviconUrl: "https://example.com/light.png",
      faviconUrlDark: "https://example.com/dark.png",
    };
    expect(toolActivityFaviconUrl(icon, "dark")).toBe("https://example.com/dark.png");
    expect(toolActivityFaviconUrl({ ...icon, faviconUrlDark: undefined }, "dark")).toBe(
      "https://example.com/light.png",
    );
  });
});
