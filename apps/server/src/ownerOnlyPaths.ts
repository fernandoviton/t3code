import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

/** Narrows existing paths to their owner: directories 0700, files 0600. Missing paths are skipped. */
export const restrictToOwner = Effect.fn("restrictToOwner")(function* (input: {
  readonly directories: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
}) {
  // Windows has no POSIX modes; its user-profile ACLs already keep these private.
  if ((yield* HostProcess.Platform) === "win32") return;
  const fs = yield* FileSystem.FileSystem;
  // chmod follows symlinks; a link here may point at a file that is not ours to change.
  const restrict = (path: string, mode: number) =>
    fs.lstat(path).pipe(
      Effect.flatMap((info) => (info.type === "SymbolicLink" ? Effect.void : fs.chmod(path, mode))),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not restrict permissions to the owner.", { path, cause }),
      ),
    );
  yield* Effect.forEach(input.directories, (path) => restrict(path, 0o700), { discard: true });
  yield* Effect.forEach(input.files, (path) => restrict(path, 0o600), { discard: true });
});

/**
 * Creates an empty owner-only file unless one exists. SQLite opens an existing file
 * as is and gives its -wal and -shm files the database's own mode.
 */
export const createOwnerOnlyFile = Effect.fn("createOwnerOnlyFile")(function* (path: string) {
  if ((yield* HostProcess.Platform) === "win32") return;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFile(path, new Uint8Array(), { flag: "wx", mode: 0o600 }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not create an owner-only file.", { path, cause }),
    ),
  );
});
