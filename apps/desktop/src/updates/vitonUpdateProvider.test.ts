// @effect-diagnostics nodeBuiltinImport:off -- Runs electron-updater's real Windows updater over fake requests.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { NsisUpdater } from "electron-updater/out/NsisUpdater.js";
import { describe, expect, it, vi } from "vite-plus/test";

import { newestVitonRelease, vitonUpdateFeed } from "./vitonUpdateProvider.ts";

const RELEASES_URL = "https://api.github.com/repos/fernandoviton/t3code/releases?per_page=30";
const CURRENT = "0.1.13-preview.20261230.41";
const NEXT = "0.1.13-preview.20261231.42";
const TAG = "viton-build-20261231-1";
const INSTALLER = "the installer";
const SHA512 = NodeCrypto.createHash("sha512").update(INSTALLER).digest("base64");

const installerUrlOf = (tag: string, version: string) =>
  `https://github.com/fernandoviton/t3code/releases/download/${tag}/T3-Code-${version}-x64.exe`;

const asset = (version: string) => ({
  name: `T3-Code-${version}-x64.exe`,
  state: "uploaded",
  size: INSTALLER.length,
  browser_download_url: "https://example.com/ignored.exe",
});

const release = (version = NEXT, tag = TAG) => ({
  tag_name: tag,
  draft: false,
  prerelease: true,
  published_at: "2026-12-31T08:00:00Z",
  body: `Unsigned Windows x64 build.\n\nSHA512: ${SHA512}`,
  assets: [asset(version)],
});

const newest = (...releases: ReadonlyArray<unknown>) =>
  newestVitonRelease(JSON.stringify(releases));

describe("newestVitonRelease", () => {
  it("builds the download from the tag and installer name", () => {
    const url = installerUrlOf(TAG, NEXT);
    expect(newest(release())).toEqual({
      version: NEXT,
      path: url,
      sha512: SHA512,
      releaseDate: "2026-12-31T08:00:00Z",
      files: [{ url, sha512: SHA512, size: INSTALLER.length }],
    });
  });

  it("picks the highest version, whatever the list order", () => {
    const versions = [
      "0.1.13-preview.20261231.9",
      "0.1.13-preview.20261231.10",
      "0.1.9-preview.20270101.11",
    ];
    expect(newest(...versions.map((version) => release(version)))?.version).toBe(versions[1]);
  });

  it("reads the digest from notes with Windows line endings", () => {
    const body = `Notes\r\nSHA512: ${SHA512}\r\nMore`;
    expect(newest({ ...release(), body })?.sha512).toBe(SHA512);
  });

  it.each([
    ["no SHA512 line", { body: "Unsigned Windows x64 build." }],
    ["no notes", { body: null }],
    ["a digest inside other text", { body: `The SHA512: ${SHA512}` }],
    ["two SHA512 lines", { body: `SHA512: ${SHA512}\nSHA512: ${SHA512}` }],
    ["a hex digest", { body: `SHA512: ${"ab".repeat(64)}` }],
    ["a short digest", { body: "SHA512: AAAA" }],
    ["text after the digest", { body: `SHA512: ${SHA512} x` }],
    ["a draft", { draft: true }],
    ["a full release", { prerelease: false }],
    ["no publish date", { published_at: null }],
    ["another tag", { tag_name: "v0.1.14" }],
    ["a path in the tag", { tag_name: `${TAG}/../x` }],
    ["a trailing newline in the tag", { tag_name: `${TAG}\n` }],
    ["no assets", { assets: [] }],
    ["a stable installer", { assets: [asset("0.1.13")] }],
    ["a nightly installer", { assets: [asset("0.1.13-nightly.20261231.42")] }],
    ["leading zeros in the version", { assets: [asset("0.1.13-preview.20261231.042")] }],
    ["a path in the installer name", { assets: [asset(`../${NEXT}`)] }],
    ["two installers", { assets: [asset(NEXT), asset(CURRENT)] }],
    ["an unfinished upload", { assets: [{ ...asset(NEXT), state: "starter" }] }],
    ["an empty installer", { assets: [{ ...asset(NEXT), size: 0 }] }],
    ["a fractional size", { assets: [{ ...asset(NEXT), size: 1.5 }] }],
  ])("skips a newer release with %s", (_name, change) => {
    expect(newest({ ...release(), ...change }, release(CURRENT))?.version).toBe(CURRENT);
  });

  it.each([null, "{", '{"message":"API rate limit exceeded"}'])(
    "fails on a reply that is not a release list: %s",
    (reply) => {
      expect(() => newestVitonRelease(reply)).toThrow();
    },
  );
});

type Reply = { readonly body: string } | { readonly redirect: string };

function startUpdater(replies: Readonly<Record<string, Reply>>) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "viton-updater-"));
  const appUpdateConfigPath = NodePath.join(dir, "app-update.yml");
  NodeFS.writeFileSync(
    appUpdateConfigPath,
    "provider: github\nowner: fernandoviton\nrepo: t3code\nupdaterCacheDirName: viton-test\n",
  );
  const requested: string[] = [];
  const sentHeaders: Array<Record<string, string>> = [];
  const executor = new ElectronHttpExecutor();
  executor.createRequest = (
    options: {
      protocol: string;
      hostname: string;
      path: string;
      headers: Record<string, string>;
    },
    callback,
  ) => {
    const url = `${options.protocol}//${options.hostname}${options.path}`;
    requested.push(url);
    sentHeaders.push(options.headers);
    const request = Object.assign(new NodeEvents.EventEmitter(), {
      abort: vi.fn(),
      end: () => {
        const reply = replies[url];
        if (reply !== undefined && "redirect" in reply) {
          request.emit("redirect", 302, "GET", reply.redirect);
          return;
        }
        const response = Object.assign(new NodeStream.PassThrough(), {
          statusCode: reply === undefined ? 404 : 200,
          statusMessage: "",
          headers: {},
        });
        callback(response);
        response.end(reply?.body);
      },
    });
    return request as unknown as Electron.ClientRequest;
  };
  const updater = new NsisUpdater(null, {
    version: CURRENT,
    name: "T3 Code",
    isPackaged: true,
    appUpdateConfigPath,
    userDataPath: dir,
    baseCachePath: dir,
    whenReady: () => Promise.resolve(),
    relaunch: () => {},
    quit: () => {},
    onQuit: () => {},
  });
  Object.assign(updater, { httpExecutor: executor });
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.disableDifferentialDownload = true;
  updater.on("error", () => {});
  updater.setFeedURL(vitonUpdateFeed);
  return {
    updater,
    requested,
    sentHeaders,
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

const installerUrl = installerUrlOf(TAG, NEXT);
const cdnUrl = "https://release-assets.githubusercontent.com/installer?sig=1";
const releases = { body: JSON.stringify([release()]) };

describe("VitonUpdateProvider in electron-updater", () => {
  it("downloads the installer through GitHub's CDN redirect", async () => {
    using run = startUpdater({
      [RELEASES_URL]: releases,
      [installerUrl]: { redirect: cdnUrl },
      [cdnUrl]: { body: INSTALLER },
    });

    expect((await run.updater.checkForUpdates())?.isUpdateAvailable).toBe(true);
    const [file] = await run.updater.downloadUpdate();

    expect(NodeFS.readFileSync(file!, "utf8")).toBe(INSTALLER);
    expect(run.requested).toEqual([RELEASES_URL, installerUrl, cdnUrl]);
    for (const headers of run.sentHeaders) {
      expect(headers["User-Agent"]).toBe("t3code-desktop-updater");
      expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain(
        "x-user-staging-id",
      );
    }
  });

  it("refuses an installer that does not match the release's digest", async () => {
    using run = startUpdater({ [RELEASES_URL]: releases, [installerUrl]: { body: "evil" } });

    await run.updater.checkForUpdates();
    await expect(run.updater.downloadUpdate()).rejects.toMatchObject({
      code: "ERR_CHECKSUM_MISMATCH",
    });
  });

  it("offers nothing when the newest release is older", async () => {
    using run = startUpdater({
      [RELEASES_URL]: { body: JSON.stringify([release("0.1.13-preview.20261229.40")]) },
    });

    expect((await run.updater.checkForUpdates())?.isUpdateAvailable).toBe(false);
  });

  it("reports a failed check when no release qualifies", async () => {
    using run = startUpdater({
      [RELEASES_URL]: { body: JSON.stringify([{ ...release(), body: "old notes" }]) },
    });

    await expect(run.updater.checkForUpdates()).rejects.toThrow("No Viton release");
  });
});
