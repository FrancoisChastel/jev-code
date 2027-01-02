import { homedir } from "node:os";
import { join } from "node:path";
import { describeConfig, describeProviderInUse } from "../core/config.js";
import { PROVIDERS } from "../core/providers.js";
import { PACKAGE_NAME, VERSION } from "../version.js";
import {
  backupFile,
  defaultServerCommand,
  holdsSecret,
  isSecretName,
  listingScope,
  type McpServerSpec,
  mcpEntryCommand,
  mcpEntryEnv,
  parseMcpListing,
  pinnedVersion,
  serverEnvFromProcess,
  toSpec,
  upsertCodexToml,
  upsertMcpServersJson,
  upsertOpencodeMcp,
  type WriteOutcome,
} from "./configs.js";
import { type Exec, type ExecResult, realExec, type Which, whichBinary } from "./exec.js";
import {
  detectHarnesses,
  HARNESS_LABEL,
  HARNESSES,
  type Harness,
  harnessPaths,
} from "./harnesses.js";
import { savedServerEnv, shellNamesHost } from "./saved.js";
import { installSkill } from "./skills.js";

export type SetupScope = "user" | "project";

export interface SetupOptions {
  /** Harnesses to configure. Default: every harness detected on this machine. */
  harnesses?: Harness[];
  /** Configure all four harnesses whether or not they are detected. */
  all?: boolean;
  scope?: SetupScope;
  home?: string;
  cwd?: string;
  dryRun?: boolean;
  /** Install the skill (default true). */
  skill?: boolean;
  /** Register the tool (default true). */
  tool?: boolean;
  /** Copy TYPESAFE_API_KEY from the environment into harness configs (default true). */
  bakeEnv?: boolean;
  /** MCP server command. Default: `npx -y <package>@<this version> mcp`. */
  command?: string[];
  /** Package spec handed to `pi install`. Default: `npm:<package>`. */
  piSource?: string;
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  which?: Which;
}

export type ActionStatus = "installed" | "updated" | "unchanged" | "planned" | "manual" | "failed";

export interface SetupAction {
  harness: Harness;
  kind: "skill" | "tool";
  status: ActionStatus;
  detail: string;
}

export interface SetupReport {
  scope: SetupScope;
  dryRun: boolean;
  harnesses: Harness[];
  actions: SetupAction[];
  notes: string[];
}

interface Resolved {
  scope: SetupScope;
  home: string;
  cwd: string;
  dryRun: boolean;
  skill: boolean;
  tool: boolean;
  bakeEnv: boolean;
  command: string[];
  piSource: string;
  env: NodeJS.ProcessEnv;
  exec: Exec;
  which: Which;
  spec: McpServerSpec;
  /** The spec carries the harness's saved environment, because the shell names no host. */
  kept?: true;
}

/** Install the Jev skill and register the Jev tool in local coding agents. */
export async function runSetup(options: SetupOptions = {}): Promise<SetupReport> {
  const env = options.env ?? process.env;
  const which = options.which ?? ((binary) => whichBinary(binary, env));
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const command = options.command ?? defaultServerCommand(PACKAGE_NAME, VERSION);
  const bakeEnv = options.bakeEnv ?? true;
  const resolved: Resolved = {
    scope: options.scope ?? "user",
    home,
    cwd,
    dryRun: options.dryRun ?? false,
    skill: options.skill ?? true,
    tool: options.tool ?? true,
    bakeEnv,
    command,
    piSource: options.piSource ?? `npm:${PACKAGE_NAME}`,
    env,
    exec: options.exec ?? realExec,
    which,
    spec: toSpec(command, serverEnvFromProcess(env, { includeApiKey: bakeEnv })),
  };

  const harnesses = options.all
    ? [...HARNESSES]
    : options.harnesses && options.harnesses.length > 0
      ? options.harnesses
      : detectHarnesses({ home, cwd, which })
          .filter((detection) => detection.detected)
          .map((detection) => detection.harness);

  const actions: SetupAction[] = [];
  const notes: string[] = [];
  const installedSkillDirs = new Map<string, Harness>();
  const keepSaved = bakeEnv && !shellNamesHost(env);
  const kept: KeptEnv[] = [];

  for (const harness of harnesses) {
    if (resolved.skill) actions.push(skillAction(harness, resolved, installedSkillDirs));
    if (!resolved.tool) continue;
    const saved = keepSaved ? savedServerEnv(harness, resolved) : undefined;
    const action = await toolAction(
      harness,
      saved ? { ...resolved, spec: { ...resolved.spec, env: saved }, kept: true } : resolved,
    );
    actions.push(action);
    if (saved && action.status !== "failed") kept.push({ harness, env: saved });
  }

  if (harnesses.length === 0) {
    notes.push(
      "No harness detected. Pass names explicitly, e.g. `jev-code setup claude codex pi opencode`, or `--all`.",
    );
  }
  if (resolved.tool) notes.push(...keyNotes(env, bakeEnv, resolved.scope, kept));
  return { scope: resolved.scope, dryRun: resolved.dryRun, harnesses, actions, notes };
}

interface KeptEnv {
  harness: Harness;
  env: Record<string, string>;
}

/** Say that saved configuration was kept, and what a project still needs from the shell. */
function keptNotes(problem: string | undefined, scope: SetupScope, kept: KeptEnv[]): string[] {
  const why = problem ?? "No API key found in this shell.";
  const names = new Intl.ListFormat("en").format(
    kept.map(({ harness }) => HARNESS_LABEL[harness]),
  );
  const notes = [
    `${why} ${names} kept the configuration saved by an earlier setup. Set a key in the shell and run setup again to replace it.`,
  ];
  // Codex has no project file: its entry is the user's, and keeps the key itself.
  const moved = kept.filter(({ harness, env }) => harness !== "codex" && holdsSecret(env));
  if (scope === "project" && moved.length) {
    const keys = [...new Set(moved.flatMap(({ env }) => Object.keys(env).filter(isSecretName)))];
    notes.push(
      `Project files no longer hold the key itself: export ${keys.join(", ")} before starting your agent. If the project file was your only copy, take the key from its .bak-* backup before deleting that.`,
    );
  }
  return notes;
}

/** Explain which key setup found, where it went, and what to do when it found none. */
function keyNotes(
  env: NodeJS.ProcessEnv,
  bakeEnv: boolean,
  scope: SetupScope,
  kept: KeptEnv[],
): string[] {
  const summary = describeConfig(env);
  if (kept.length) return keptNotes(summary.problem, scope, kept);
  if (!summary.hasApiKey) {
    const names = PROVIDERS.map((provider) => provider.keyEnv).join(", ");
    return [
      `No API key found in this shell (${names}), so none was written into any config. The tool reads the key from the environment at runtime: export one before starting your agent, or run setup again in a terminal and paste it when asked.`,
    ];
  }
  if (summary.problem) return [`${summary.problem} No key was written into any config.`];
  const using = describeProviderInUse(summary) ?? "";
  const placement = !bakeEnv
    ? "Not copied into any config (--no-env); the tool reads it from the environment at runtime."
    : scope === "project"
      ? `Project files get committed, so they name ${summary.keyEnv} for the harness to read from your shell and never hold the key: export ${summary.keyEnv} before starting your agent.`
      : "The key was copied into the harness configs that store server environments, readable by you only, so the tool works even when a harness filters the shell environment. Re-run with --no-env to skip that.";
  return [`${using} ${placement}`, ...summary.notes];
}

function skillAction(
  harness: Harness,
  resolved: Resolved,
  installedSkillDirs: Map<string, Harness>,
): SetupAction {
  const paths = harnessPaths(harness, resolved.home, resolved.cwd);
  const skillsDir = resolved.scope === "user" ? paths.userSkillsDir : paths.projectSkillsDir;
  const sharedWith = installedSkillDirs.get(skillsDir);
  if (sharedWith) {
    return {
      harness,
      kind: "skill",
      status: "unchanged",
      detail: `${join(skillsDir, "jev")} (shared with ${HARNESS_LABEL[sharedWith]})`,
    };
  }
  try {
    const result = installSkill(skillsDir, { dryRun: resolved.dryRun });
    installedSkillDirs.set(skillsDir, harness);
    return { harness, kind: "skill", status: result.status, detail: result.path };
  } catch (error) {
    return { harness, kind: "skill", status: "failed", detail: (error as Error).message };
  }
}

async function toolAction(harness: Harness, resolved: Resolved): Promise<SetupAction> {
  switch (harness) {
    case "claude":
      return claudeTool(resolved);
    case "codex":
      return codexTool(resolved);
    case "pi":
      return piTool(resolved);
    case "opencode":
      return opencodeTool(resolved);
  }
}

function fromOutcome(harness: Harness, outcome: WriteOutcome, path: string): SetupAction {
  if (!outcome.changed) return { harness, kind: "tool", status: "unchanged", detail: path };
  if (outcome.planned) return { harness, kind: "tool", status: "planned", detail: path };
  const backup = outcome.backup ? ` (backup: ${outcome.backup})` : "";
  const status = outcome.updated ? "updated" : "installed";
  return { harness, kind: "tool", status, detail: `${path}${backup}` };
}

function failed(harness: Harness, detail: string): SetupAction {
  return { harness, kind: "tool", status: "failed", detail };
}

/** `v0.2.1`, `unpinned`, or the command itself for a custom launcher. */
function describeCommand(command: readonly string[]): string {
  const pin = pinnedVersion(command, PACKAGE_NAME);
  if (pin) return `v${pin}`;
  return command.includes(PACKAGE_NAME) ? "unpinned" : shellQuote(command);
}

type Run = (args: string[]) => Promise<ExecResult>;

interface CliRegistration {
  cli: "claude" | "codex";
  binary: string;
  /** Shown in the report for a fresh registration: the scope or the config path. */
  where: string;
  addArgs: string[];
  removeArgs: string[];
  /** What the harness runs today for the scope being configured, or undefined when nothing. */
  current: (run: Run) => Promise<string[] | undefined>;
  /** True when the current entry must be rewritten even if its command matches. */
  stale?: boolean;
}

/**
 * Register through the harness CLI. The current registration is read first, so setup can
 * leave a matching one alone, replace one that differs (moving the pin), or add a new one,
 * whether the CLI overwrites duplicates (codex) or refuses them (claude). A listing prints
 * arguments space-separated, so the fast path is skipped when an argument contains whitespace.
 */
async function registerViaCli(
  harness: Harness,
  resolved: Resolved,
  reg: CliRegistration,
): Promise<SetupAction> {
  const run: Run = (args) =>
    resolved.exec(reg.binary, args, { cwd: resolved.cwd, env: resolved.env });
  const redact = (result: { stdout: string; stderr: string }) =>
    redactSecrets(`${result.stdout}${result.stderr}`, resolved.spec.env).trim();
  const wanted = [resolved.spec.command, ...resolved.spec.args];
  const current = await reg.current(run);
  const comparable = wanted.every((arg) => !/\s/.test(arg));
  if (!reg.stale && current && comparable && current.join(" ") === wanted.join(" ")) {
    return {
      harness,
      kind: "tool",
      status: "unchanged",
      detail: `already registered with this command (${describeCommand(current)})`,
    };
  }
  let added = await run(reg.addArgs);
  if (added.code !== 0 && /already/i.test(redact(added))) {
    const removed = await run(reg.removeArgs);
    if (removed.code !== 0) {
      return failed(harness, `${reg.cli} mcp remove failed: ${redact(removed)}`);
    }
    added = await run(reg.addArgs);
    if (added.code !== 0) {
      const why = redact(added) || `exit ${added.code}`;
      return failed(
        harness,
        `${reg.cli} removed the previous registration but re-adding failed (${why}). Run: ${reg.cli} ${redactedCommand(reg.addArgs)}`,
      );
    }
  }
  if (added.code !== 0) {
    return failed(harness, redact(added) || `${reg.cli} exited with ${added.code}`);
  }
  if (current) {
    return {
      harness,
      kind: "tool",
      status: "updated",
      detail: `re-registered via ${reg.cli} mcp add (was ${describeCommand(current)}, now ${describeCommand(wanted)})`,
    };
  }
  return {
    harness,
    kind: "tool",
    status: "installed",
    detail: `registered via ${reg.cli} mcp add (${reg.where})`,
  };
}

/** Read a `mcp get jev` listing, accepting it only for the scope it reports, when it says. */
async function listedCommand(run: Run, scope?: RegExp): Promise<string[] | undefined> {
  const listing = await run(["mcp", "get", "jev"]);
  if (listing.code !== 0) return undefined;
  const reported = listingScope(listing.stdout);
  if (scope && reported && !scope.test(reported)) return undefined;
  return parseMcpListing(listing.stdout);
}

function envArgs(flag: string, env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([key, value]) => [flag, `${key}=${value}`]);
}

function shellQuote(args: readonly string[]): string {
  return args
    .map((arg) => (/^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`))
    .join(" ");
}

function redactedCommand(args: readonly string[]): string {
  return shellQuote(
    args.map((arg) =>
      /^[A-Z0-9_]+=\$\{[A-Z0-9_]+\}$/.test(arg)
        ? arg
        : arg.replace(/^([A-Z0-9_]*(?:API_KEY|TOKEN)=)[\s\S]+$/, "$1<your key>"),
    ),
  );
}

/** A harness CLI that echoes its argv on failure would print the key; strip every secret value. */
function redactSecrets(text: string, env: Record<string, string>): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (isSecretName(name) && value) out = out.split(value).join("<redacted>");
  }
  return out;
}

/**
 * Project files are meant to be committed, so a key never goes in one: each key variable is
 * written as a reference the harness expands from its own environment when it starts the server.
 */
function withKeyReferences(
  spec: McpServerSpec,
  reference: (name: string) => string,
): McpServerSpec {
  const env = Object.fromEntries(
    Object.entries(spec.env).map(([name, value]) => [
      name,
      isSecretName(name) ? reference(name) : value,
    ]),
  );
  return { ...spec, env };
}

function specFor(resolved: Resolved, reference: (name: string) => string): McpServerSpec {
  return resolved.scope === "project" ? withKeyReferences(resolved.spec, reference) : resolved.spec;
}

/** A project file that held the key itself, as setup wrote them up to 0.5.1. */
function leakedProjectKey(resolved: Resolved, path: string, root: "mcp" | "mcpServers"): boolean {
  return resolved.scope === "project" && holdsSecret(mcpEntryEnv(path, root) ?? {});
}

/** Rewriting the entry is not enough once a key has sat in a file that may be committed. */
function withLeakWarning(action: SetupAction, leaked: boolean, path: string): SetupAction {
  if (!leaked || action.status === "failed" || action.status === "manual") return action;
  return {
    ...action,
    detail: `${action.detail}. The previous entry in ${path} held the key itself and now names its variable instead. If that file was ever committed or shared, rotate the key; delete any ${path}.bak-* backup, which still holds it`,
  };
}

async function claudeTool(resolved: Resolved): Promise<SetupAction> {
  const harness: Harness = "claude";
  // Claude Code expands `${VAR}` in .mcp.json.
  const spec = specFor(resolved, (name) => `\${${name}}`);
  const args = [
    "mcp",
    "add",
    "--scope",
    resolved.scope,
    "jev",
    ...envArgs("-e", spec.env),
    "--",
    spec.command,
    ...spec.args,
  ];
  const binary = resolved.which("claude");
  const projectFile = join(resolved.cwd, ".mcp.json");
  const leaked = leakedProjectKey(resolved, projectFile, "mcpServers") && !resolved.dryRun;
  if (!binary) {
    if (resolved.scope === "project") {
      return withLeakWarning(
        fromOutcome(
          harness,
          upsertMcpServersJson(projectFile, spec, { dryRun: resolved.dryRun }),
          projectFile,
        ),
        leaked,
        projectFile,
      );
    }
    return {
      harness,
      kind: "tool",
      status: "manual",
      detail: `\`claude\` not found on PATH. Run: claude ${redactedCommand(args)}`,
    };
  }
  if (resolved.dryRun) {
    return { harness, kind: "tool", status: "planned", detail: `claude ${redactedCommand(args)}` };
  }
  // `claude mcp get` ignores scope, so read the scope being written: the project's .mcp.json
  // directly, or the listing only when it reports the user scope.
  const current =
    resolved.scope === "project"
      ? async () => mcpEntryCommand(join(resolved.cwd, ".mcp.json"), "mcpServers")
      : (run: Run) => listedCommand(run, /user/i);
  // The CLI rewrites .mcp.json without a backup, and this may be the key's only copy.
  if (leaked && resolved.kept) backupFile(projectFile);
  const action = await registerViaCli(harness, resolved, {
    cli: "claude",
    binary,
    where: `${resolved.scope} scope`,
    addArgs: args,
    removeArgs: ["mcp", "remove", "-s", resolved.scope, "jev"],
    current,
    stale: leaked,
  });
  return withLeakWarning(action, leaked, projectFile);
}

async function codexTool(resolved: Resolved): Promise<SetupAction> {
  const harness: Harness = "codex";
  const { spec } = resolved;
  const configPath = join(resolved.home, ".codex", "config.toml");
  const binary = resolved.which("codex");
  const args = [
    "mcp",
    "add",
    "jev",
    ...envArgs("--env", spec.env),
    "--",
    spec.command,
    ...spec.args,
  ];
  if (!binary) {
    return fromOutcome(
      harness,
      upsertCodexToml(configPath, spec, { dryRun: resolved.dryRun }),
      configPath,
    );
  }
  if (resolved.dryRun) {
    return { harness, kind: "tool", status: "planned", detail: `codex ${redactedCommand(args)}` };
  }
  return registerViaCli(harness, resolved, {
    cli: "codex",
    binary,
    where: configPath,
    addArgs: args,
    removeArgs: ["mcp", "remove", "jev"],
    current: (run) => listedCommand(run),
  });
}

async function piTool(resolved: Resolved): Promise<SetupAction> {
  const harness: Harness = "pi";
  // Project scope edits .pi/settings.json, which pi only touches for a trusted project.
  const args = [
    "install",
    ...(resolved.scope === "project" ? ["-l", "--approve"] : []),
    resolved.piSource,
  ];
  const binary = resolved.which("pi");
  if (!binary) {
    return {
      harness,
      kind: "tool",
      status: "manual",
      detail: `\`pi\` not found on PATH. Run: pi ${shellQuote(args)}`,
    };
  }
  if (resolved.dryRun) {
    return { harness, kind: "tool", status: "planned", detail: `pi ${shellQuote(args)}` };
  }
  const result = await resolved.exec(binary, args, { cwd: resolved.cwd, env: resolved.env });
  if (result.code === 0) {
    return {
      harness,
      kind: "tool",
      status: "installed",
      detail: `pi ${shellQuote(args)} (run /reload inside pi)`,
    };
  }
  return {
    harness,
    kind: "tool",
    status: "failed",
    detail:
      redactSecrets(`${result.stdout}${result.stderr}`, resolved.spec.env).trim() ||
      `pi exited with ${result.code}`,
  };
}

async function opencodeTool(resolved: Resolved): Promise<SetupAction> {
  const harness: Harness = "opencode";
  const configPath =
    resolved.scope === "user"
      ? join(resolved.home, ".config", "opencode", "opencode.json")
      : join(resolved.cwd, "opencode.json");
  // OpenCode expands `{env:VAR}` anywhere in its config.
  const spec = specFor(resolved, (name) => `{env:${name}}`);
  const leaked = leakedProjectKey(resolved, configPath, "mcp") && !resolved.dryRun;
  return withLeakWarning(
    fromOutcome(
      harness,
      upsertOpencodeMcp(configPath, spec, { dryRun: resolved.dryRun }),
      configPath,
    ),
    leaked,
    configPath,
  );
}

export * from "./configs.js";
export { type Exec, type ExecResult, realExec, type Which, whichBinary } from "./exec.js";
export {
  detectHarnesses,
  HARNESS_LABEL,
  HARNESSES,
  type Harness,
  type HarnessDetection,
  harnessPaths,
  parseHarness,
} from "./harnesses.js";
export {
  bundledSkillDir,
  installSkill,
  listFiles,
  SKILL_NAME,
  type SkillInstallStatus,
} from "./skills.js";
