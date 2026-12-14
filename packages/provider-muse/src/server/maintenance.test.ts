import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { compareMuseVersions, museMaintenance, parseMuseVersion } from "./maintenance.ts";

it.layer(NodeServices.layer)("Muse maintenance", (it) => {
  it.effect(
    "compares numeric native release revisions and preserves the CLI release identity",
    () =>
      Effect.sync(() => {
        expect(parseMuseVersion("Muse Code 1.1.1 (1.1.1-R2514.1)")).toBe("1.1.1-R2514.1");
        expect(compareMuseVersions("1.1.1-R9.1", "1.1.1-R10.1")).toBeLessThan(0);
        expect(compareMuseVersions("1.1.1-R2514.1", "1.1.1-R2514.2")).toBeLessThan(0);
        expect(compareMuseVersions("1.2.0-R1.1", "1.1.1-R2514.2")).toBeGreaterThan(0);
        expect(compareMuseVersions("1.4.3", "1.4.3-R5018.1")).toBe(0);
        expect(compareMuseVersions("1.4.2", "1.4.3-R5018.1")).toBeLessThan(0);
      }),
  );

  it.effect("updates only a recognized launcher at the resolved instance path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-maintenance-" });
      const binaryPath = `${directory}/custom muse`;
      const context = {
        binaryPath,
        resolvedCommandPath: binaryPath,
        realCommandPath: binaryPath,
        platform: "linux" as const,
        env: { MUSE_CHANNEL: "muse-canary" },
      };
      yield* fs.writeFileString(
        binaryPath,
        "#!/bin/bash\n# muse-code/launcher-2\n# MUSE_SYNC_UPDATE\n",
      );
      const result = yield* museMaintenance.resolve(context);
      expect(result.update).toMatchObject({
        executable: binaryPath,
        args: ["--version"],
        lockKey: `muse:${binaryPath}`,
        env: {
          MUSE_CHANNEL: "muse-canary",
          MUSE_NO_AUTO_UPDATE: "0",
          MUSE_SYNC_UPDATE: "1",
          MUSE_UPDATE_INTERVAL_SECONDS: "0",
        },
      });
      expect(result.update?.command).toBe(
        `MUSE_CHANNEL=muse-canary MUSE_NO_AUTO_UPDATE=0 MUSE_SYNC_UPDATE=1 MUSE_UPDATE_INTERVAL_SECONDS=0 '${binaryPath}' --version`,
      );
      expect(result.compareVersions).toBe(compareMuseVersions);
      yield* fs.writeFileString(binaryPath, "standalone binary");
      expect((yield* museMaintenance.resolve(context)).update).toBeNull();
      expect((yield* museMaintenance.resolve(null)).update).toBeNull();
    }),
  );
});
