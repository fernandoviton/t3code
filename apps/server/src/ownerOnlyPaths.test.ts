// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { deriveServerPaths, ensureServerDirectories } from "./config.ts";
import { createOwnerOnlyFile, restrictToOwner } from "./ownerOnlyPaths.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const mode = (path: string) => NodeFS.statSync(path).mode & 0o777;

it.layer(NodeServices.layer)("owner-only server paths", (it) => {
  it.effect.skipIf(windowsHost)(
    "creates the state, attachment and log directories owner-only and tightens looser ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-only-" });
        const paths = yield* deriveServerPaths(baseDir, undefined);

        yield* ensureServerDirectories(paths);
        for (const directory of [
          paths.stateDir,
          paths.attachmentsDir,
          paths.logsDir,
          paths.providerLogsDir,
          paths.egressLogsDir,
          paths.terminalLogsDir,
        ]) {
          assert.strictEqual(mode(directory), 0o700, directory);
        }

        // An install from an older build: a world-readable database and group-writable folders.
        for (const directory of [paths.stateDir, paths.attachmentsDir, paths.logsDir]) {
          NodeFS.chmodSync(directory, 0o775);
        }
        for (const suffix of ["", "-wal", "-shm"]) {
          NodeFS.writeFileSync(`${paths.dbPath}${suffix}`, "");
          NodeFS.chmodSync(`${paths.dbPath}${suffix}`, 0o644);
        }
        yield* ensureServerDirectories(paths);
        for (const directory of [paths.stateDir, paths.attachmentsDir, paths.logsDir]) {
          assert.strictEqual(mode(directory), 0o700, directory);
        }
        for (const suffix of ["", "-wal", "-shm"]) {
          assert.strictEqual(mode(`${paths.dbPath}${suffix}`), 0o600, suffix || "database");
        }
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "creates a missing database file owner-only and leaves an existing one alone",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-only-db-" });
        const dbPath = NodePath.join(directory, "statev2.sqlite");

        yield* createOwnerOnlyFile(dbPath);
        assert.strictEqual(mode(dbPath), 0o600);
        assert.strictEqual(NodeFS.readFileSync(dbPath).length, 0);

        NodeFS.writeFileSync(dbPath, "existing");
        yield* createOwnerOnlyFile(dbPath);
        assert.strictEqual(NodeFS.readFileSync(dbPath, "utf8"), "existing");
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("leaves symlinks and their targets alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-only-link-" });
      const targetFile = NodePath.join(directory, "shared.txt");
      const targetDir = NodePath.join(directory, "shared");
      NodeFS.writeFileSync(targetFile, "");
      NodeFS.chmodSync(targetFile, 0o644);
      NodeFS.mkdirSync(targetDir, { mode: 0o755 });
      NodeFS.chmodSync(targetDir, 0o755);
      const fileLink = NodePath.join(directory, "statev2.sqlite");
      const dirLink = NodePath.join(directory, "logs");
      NodeFS.symlinkSync(targetFile, fileLink);
      NodeFS.symlinkSync(targetDir, dirLink);

      yield* restrictToOwner({ directories: [dirLink], files: [fileLink] });
      assert.strictEqual(mode(targetFile), 0o644);
      assert.strictEqual(mode(targetDir), 0o755);
    }).pipe(Effect.scoped),
  );
});
