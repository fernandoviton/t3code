import { compareSemverVersions } from "@t3tools/shared/semver";
import { VITON_UPDATE_REPOSITORY, VITON_VERSION_PATTERN } from "@t3tools/shared/vitonUpdateFeed";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Provider, type ResolvedUpdateFileInfo, type UpdateInfo } from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

import type { ElectronUpdaterFeedUrl } from "../electron/ElectronUpdater.ts";

const REPOSITORY_PATH = `${VITON_UPDATE_REPOSITORY.owner}/${VITON_UPDATE_REPOSITORY.repo}`;
const RELEASES_URL = `https://api.github.com/repos/${REPOSITORY_PATH}/releases?per_page=30`;
const USER_AGENT = "t3code-desktop-updater";

const TAG_PATTERN = /^viton-build-\d{8}-[1-9]\d*$/;
const INSTALLER_PATTERN = /^T3-Code-(.+)-x64\.exe$/;
// GitHub returns CRLF in notes edited on its website.
const SHA512_LINE_PATTERN = /^SHA512: (.*?)\r?$/gm;

const decodeReleaseList = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

const decodeRelease = Schema.decodeUnknownOption(
  Schema.Struct({
    tag_name: Schema.String.check(Schema.isPattern(TAG_PATTERN)),
    draft: Schema.Literal(false),
    prerelease: Schema.Literal(true),
    published_at: Schema.String,
    body: Schema.String,
    assets: Schema.Array(
      Schema.Struct({ name: Schema.String, state: Schema.String, size: Schema.Number }),
    ),
  }),
);

function readSha512(body: string): string | undefined {
  const [line, ...others] = body.matchAll(SHA512_LINE_PATTERN);
  const value = line?.[1];
  if (value === undefined || others.length > 0) return undefined;
  const bytes = Buffer.from(value, "base64");
  // Buffer skips characters it cannot decode, so only a round trip proves strict base64.
  return bytes.length === 64 && bytes.toString("base64") === value ? value : undefined;
}

function readRelease(raw: unknown): UpdateInfo | undefined {
  const release = Option.getOrUndefined(decodeRelease(raw));
  if (release === undefined) return undefined;
  const installers = release.assets.flatMap((asset) => {
    const version = INSTALLER_PATTERN.exec(asset.name)?.[1];
    return version !== undefined && VITON_VERSION_PATTERN.test(version)
      ? [{ ...asset, version }]
      : [];
  });
  const [installer] = installers;
  const sha512 = readSha512(release.body);
  if (
    installer === undefined ||
    installers.length > 1 ||
    installer.state !== "uploaded" ||
    !Number.isSafeInteger(installer.size) ||
    installer.size <= 0 ||
    sha512 === undefined
  ) {
    return undefined;
  }
  const url = `https://github.com/${REPOSITORY_PATH}/releases/download/${release.tag_name}/${installer.name}`;
  return {
    version: installer.version,
    path: url,
    sha512,
    releaseDate: release.published_at,
    files: [{ url, sha512, size: installer.size }],
  };
}

/** The highest version among well-formed Viton releases. Anything else in the list is skipped. */
export function newestVitonRelease(releases: string | null): UpdateInfo | undefined {
  return decodeReleaseList(releases)
    .flatMap((raw) => readRelease(raw) ?? [])
    .reduce<UpdateInfo | undefined>(
      (newest, release) =>
        newest === undefined || compareSemverVersions(release.version, newest.version) > 0
          ? release
          : newest,
      undefined,
    );
}

/** Reads Viton's public GitHub releases; electron-updater checks the installer's SHA-512. */
class VitonUpdateProvider extends Provider<UpdateInfo> {
  constructor(_options: unknown, _updater: unknown, runtimeOptions: ProviderRuntimeOptions) {
    super(runtimeOptions);
  }

  // electron-updater passes a persistent per-install ID here. GitHub has no use for it.
  override setRequestHeaders(): void {}

  // Without these the installer download would send that same ID.
  override get fileExtraDownloadHeaders() {
    return { accept: "*/*", "User-Agent": USER_AGENT };
  }

  override async getLatestVersion(): Promise<UpdateInfo> {
    const newest = newestVitonRelease(
      await this.httpRequest(new URL(RELEASES_URL), {
        accept: "application/vnd.github+json",
        "User-Agent": USER_AGENT,
      }),
    );
    if (newest === undefined) throw new Error("No Viton release with a SHA512 line was found.");
    return newest;
  }

  override resolveFiles(info: UpdateInfo): Array<ResolvedUpdateFileInfo> {
    return info.files.map((file) => ({ url: new URL(file.url), info: file }));
  }
}

export const vitonUpdateFeed = {
  provider: "custom",
  updateProvider: VitonUpdateProvider,
} as unknown as ElectronUpdaterFeedUrl;
