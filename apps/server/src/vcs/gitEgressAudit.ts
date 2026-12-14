import type { EgressAuditEvent } from "../egressAudit.ts";

// Server-run git commands that talk to a remote, for the egress audit log.

const REMOTE_SUBCOMMANDS = new Set(["fetch", "pull", "push", "clone", "ls-remote"]);
const GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
]);
const OPTIONS_WITH_VALUE = new Set([
  "--depth",
  "--deepen",
  "--shallow-since",
  "--shallow-exclude",
  "--upload-pack",
  "--receive-pack",
  "--exec",
  "-o",
  "--push-option",
  "--server-option",
  "--filter",
  "-b",
  "--branch",
  "--origin",
  "--reference",
  "-j",
  "--jobs",
  "--negotiation-tip",
]);

export interface GitRemoteOperation {
  readonly subcommand: string;
  readonly remote?: string;
}

/** The remote operation `git <args>` performs, or undefined for local work. */
export function gitRemoteOperation(args: ReadonlyArray<string>): GitRemoteOperation | undefined {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    index += GLOBAL_OPTIONS_WITH_VALUE.has(args[index]!) ? 2 : 1;
  }
  const subcommand = args[index];
  if (subcommand === undefined) return undefined;
  const rest = args.slice(index + 1);
  if (subcommand === "remote" || subcommand === "submodule") {
    return rest[0] === "update" ? { subcommand: `${subcommand} update` } : undefined;
  }
  if (!REMOTE_SUBCOMMANDS.has(subcommand)) return undefined;
  if (subcommand === "ls-remote" && rest.includes("--get-url")) return undefined;
  for (let at = 0; at < rest.length; at++) {
    const arg = rest[at]!;
    if (arg === "--") {
      const remote = rest[at + 1];
      return remote === undefined ? { subcommand } : { subcommand, remote };
    }
    if (arg.startsWith("-")) {
      if (OPTIONS_WITH_VALUE.has(arg)) at++;
      continue;
    }
    return { subcommand, remote: arg };
  }
  return { subcommand };
}

const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/;
const WINDOWS_PATH = /^[a-z]:[\\/]/i;

function remoteTarget(remoteUrl: string): Partial<EgressAuditEvent> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remoteUrl)) {
    try {
      const url = new URL(remoteUrl);
      url.username = "";
      url.password = "";
      return { url: url.href };
    } catch {
      return {};
    }
  }
  const scp = WINDOWS_PATH.test(remoteUrl) ? null : SCP_LIKE.exec(remoteUrl);
  return scp ? { scheme: "ssh", host: scp[1]!, path: scp[2]! } : {};
}

export function gitRemoteEgressEvent(input: {
  readonly operation: GitRemoteOperation;
  readonly remoteUrl: string | undefined;
  readonly cwd: string;
}): EgressAuditEvent {
  const { subcommand, remote } = input.operation;
  return {
    source: "child-process",
    decision: "observed",
    tool: `git ${subcommand}`,
    ...(input.remoteUrl === undefined ? {} : remoteTarget(input.remoteUrl)),
    command: remote === undefined ? `git ${subcommand}` : `git ${subcommand} ${remote}`,
    cwd: input.cwd,
  };
}

/** Whether `remote` is already a URL or path rather than a configured remote's name. */
export const isRemoteLocation = (remote: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(remote) ||
  WINDOWS_PATH.test(remote) ||
  SCP_LIKE.test(remote) ||
  /^[./~]/.test(remote);
