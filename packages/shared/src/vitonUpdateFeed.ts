/** The public repository whose releases update Viton builds. scripts/build-desktop-artifact.ts reads it too. */
export const VITON_UPDATE_REPOSITORY = { owner: "fernandoviton", repo: "t3code" } as const;

/** Strict semver without leading zeros, which electron-updater could not parse. */
export const VITON_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-preview\.[1-9]\d{7}\.(?:0|[1-9]\d*)$/;

/** Viton publishes only Windows x64 installers, always as preview versions. */
export function isVitonWindowsBuild(input: {
  readonly platform: string;
  readonly arch: string | undefined;
  readonly version: string;
}): boolean {
  return (
    input.platform === "win32" && input.arch === "x64" && VITON_VERSION_PATTERN.test(input.version)
  );
}
