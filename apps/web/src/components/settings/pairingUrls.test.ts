import { describe, expect, it } from "vite-plus/test";

import { resolveDesktopPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  it.each([
    ["http://192.168.1.44:3773", "http://192.168.1.44:3773/pair#token=PAIRCODE"],
    [
      "https://host.tailnet.example.ts.net",
      "https://host.tailnet.example.ts.net/pair#token=PAIRCODE",
    ],
  ])("pairs %s through its own /pair page", (endpointUrl, expected) => {
    expect(resolveDesktopPairingUrl(endpointUrl, "PAIRCODE")).toBe(expected);
  });
});
