import { describe, expect, it } from "vite-plus/test";

import { gitRemoteEgressEvent, gitRemoteOperation, isRemoteLocation } from "./gitEgressAudit.ts";

describe("gitRemoteOperation", () => {
  it.each([
    [["fetch", "--quiet", "--", "origin"], { subcommand: "fetch", remote: "origin" }],
    [
      ["fetch", "--quiet", "--no-tags", "--", "fork", "main"],
      { subcommand: "fetch", remote: "fork" },
    ],
    [
      ["-c", "core.hooksPath=/x", "push", "--", "origin", "HEAD:refs/heads/a"],
      { subcommand: "push", remote: "origin" },
    ],
    [["push"], { subcommand: "push" }],
    [["pull", "--ff-only"], { subcommand: "pull" }],
    [["fetch", "--depth", "1", "upstream"], { subcommand: "fetch", remote: "upstream" }],
    [
      ["clone", "--filter=blob:none", "https://github.com/a/b.git", "/tmp/b"],
      { subcommand: "clone", remote: "https://github.com/a/b.git" },
    ],
    [["ls-remote", "origin"], { subcommand: "ls-remote", remote: "origin" }],
    [["-C", "/repo", "remote", "update"], { subcommand: "remote update" }],
  ] as const)("reads %j", (args, expected) => {
    expect(gitRemoteOperation(args)).toEqual(expected);
  });

  it.each([
    [["status", "--porcelain"]],
    [["remote", "get-url", "--", "origin"]],
    [["remote", "-v"]],
    [["ls-remote", "--get-url", "origin"]],
    [["config", "--get", "remote.origin.url"]],
    [["log", "--", "push"]],
  ] as const)("ignores %j", (args) => {
    expect(gitRemoteOperation(args)).toBeUndefined();
  });
});

describe("gitRemoteEgressEvent", () => {
  it("records the resolved remote URL without credentials", () => {
    expect(
      gitRemoteEgressEvent({
        operation: { subcommand: "push", remote: "origin" },
        remoteUrl: "https://x-access-token:ghs_secret123456@github.com/fernando/t3code.git",
        cwd: "/repo",
      }),
    ).toEqual({
      source: "child-process",
      decision: "observed",
      tool: "git push",
      url: "https://github.com/fernando/t3code.git",
      command: "git push origin",
      cwd: "/repo",
    });
  });

  it("reads the host of an scp-style remote", () => {
    expect(
      gitRemoteEgressEvent({
        operation: { subcommand: "fetch", remote: "origin" },
        remoteUrl: "git@github.com:fernando/t3code.git",
        cwd: "/repo",
      }),
    ).toMatchObject({ scheme: "ssh", host: "github.com", path: "fernando/t3code.git" });
  });

  it("still records the remote name when the URL is unknown", () => {
    expect(
      gitRemoteEgressEvent({
        operation: { subcommand: "pull" },
        remoteUrl: undefined,
        cwd: "/repo",
      }),
    ).toEqual({
      source: "child-process",
      decision: "observed",
      tool: "git pull",
      command: "git pull",
      cwd: "/repo",
    });
  });
});

describe("Windows paths", () => {
  it("treats a drive path as a local location, not an scp-style host", () => {
    expect(isRemoteLocation("C:\\repo\\x.git")).toBe(true);
    expect(isRemoteLocation("D:/repos/x.git")).toBe(true);
    const event = gitRemoteEgressEvent({
      operation: { subcommand: "fetch", remote: "origin" },
      remoteUrl: "C:\\repo\\x.git",
      cwd: "C:\\work",
    });
    expect(event).not.toHaveProperty("host");
    expect(event).not.toHaveProperty("scheme");
  });
});
