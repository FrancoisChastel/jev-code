import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describeConfig, ENV } from "../core/config.js";
import { PROVIDERS } from "../core/providers.js";

/** How to launch the MCP server, plus the environment to hand it. */
export interface McpServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export const MCP_SERVER_KEY = "jev";

/**
 * `npx -y <package>@<version> mcp` works anywhere Node is installed, without a global install.
 * The pin matters: npx keeps the first version it cached for an unpinned name and never checks
 * for a newer one, so an unpinned command silently freezes. A pinned command starts fast and
 * works offline once cached, and re-running setup moves the pin deliberately.
 */
export function defaultServerCommand(packageName: string, version?: string): string[] {
  return ["npx", "-y", version ? `${packageName}@${version}` : packageName, "mcp"];
}

/** The version a launch command pins the package to; undefined when it floats or is custom. */
export function pinnedVersion(command: readonly string[], packageName: string): string | undefined {
  const prefix = `${packageName}@`;
  const spec = command.find((arg) => arg.startsWith(prefix));
  return spec ? spec.slice(prefix.length) : undefined;
}

/**
 * The launch command shown by `claude mcp get jev` or `codex mcp get jev`: a `Command:` line
 * and an `Args:` line (Codex prints them in lower case, and `-` for no args).
 */
/** The `Scope:` line of a `claude mcp get` listing, e.g. "User config" or "Project config". */
export function listingScope(listing: string): string | undefined {
  return /^[ \t]*scope:[ \t]*(\S.*)$/im.exec(listing)?.[1]?.trim();
}

export function parseMcpListing(listing: string): string[] | undefined {
  const command = /^[ \t]*command:[ \t]*(\S.*)$/im.exec(listing)?.[1]?.trim();
  if (!command) return undefined;
  const args = /^[ \t]*args:[ \t]*(\S.*)?$/im.exec(listing)?.[1]?.trim() ?? "";
  return [command, ...args.split(/\s+/).filter((arg) => arg && arg !== "-")];
}

export function toSpec(command: readonly string[], env: Record<string, string>): McpServerSpec {
  const [head, ...rest] = command;
  if (!head) throw new Error("The MCP server command must not be empty.");
  return { command: head, args: rest, env };
}

/**
 * The variables worth carrying into a harness config, when set: the one key in use (never
 * the others), the provider choice, and the base URL and model overrides.
 */
export function serverEnvFromProcess(
  env: NodeJS.ProcessEnv,
  options: { includeApiKey: boolean },
): Record<string, string> {
  const out: Record<string, string> = {};
  const names: string[] = [];
  if (options.includeApiKey) {
    const { keyEnv } = describeConfig(env);
    if (keyEnv) names.push(keyEnv);
  }
  names.push(ENV.provider, ENV.baseUrl, ENV.model);
  for (const provider of PROVIDERS) {
    if (provider.hostEnv) names.push(provider.hostEnv);
    if (provider.endpoint) names.push(provider.endpoint.env);
  }
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) out[name] = value;
  }
  return out;
}

export interface WriteOutcome {
  changed: boolean;
  backup?: string;
  planned?: boolean;
  /** An existing entry was replaced rather than added. */
  updated?: boolean;
}

/** Read a JSON file, tolerating absence; malformed content is an error, never overwritten. */
export function readJsonFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${path} is not valid JSON (${(error as Error).message}); fix it or move it aside.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** Variables whose value is a credential: never shown, and kept out of files others can read. */
export function isSecretName(name: string): boolean {
  return /(?:API_KEY|TOKEN)$/.test(name);
}

const SETTING_NAMES: ReadonlySet<string> = new Set([
  ENV.provider,
  ENV.baseUrl,
  ENV.model,
  ...PROVIDERS.flatMap(({ hostEnv, endpoint }) => [hostEnv ?? [], endpoint?.env ?? []].flat()),
]);

/**
 * True when a variable's value may be shown: a reference, or one of our own settings. A saved
 * entry can hold variables a user added, a proxy URL with a password say, so the rest is hidden.
 */
export function isShowable(name: string, value: string): boolean {
  return isReference(value) || (SETTING_NAMES.has(name) && !value.includes("@"));
}

/** A reference a harness expands at launch, like `${TYPESAFE_API_KEY}`, is not a secret. */
export function isReference(value: string): boolean {
  return /^(?:\$\{[A-Za-z0-9_]+\}|\{env:[A-Za-z0-9_]+\})$/.test(value);
}

/** True when the environment handed to a server carries a credential's value. */
export function holdsSecret(env: Record<string, string>): boolean {
  return Object.entries(env).some(([name, value]) => isSecretName(name) && !isReference(value));
}

const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;

/**
 * Back up (when present) and write a file, creating parent directories. A file that will hold
 * a key is made readable by its owner only, and so is every backup, since a backup keeps the
 * previous key. Backups never overwrite an existing file. Everything after the first read goes
 * through file descriptors, so the path cannot be swapped between a check and a write.
 */
export function writeFileWithBackup(
  path: string,
  content: string,
  options: { secret?: boolean } = {},
): string | undefined {
  const previous = readIfPresent(path);
  const backup = previous === undefined ? undefined : writeBackup(path, previous);
  mkdirSync(dirname(path), { recursive: true, ...(options.secret ? { mode: PRIVATE_DIR } : {}) });
  writeThroughDescriptor(path, content, options.secret ? PRIVATE_FILE : undefined);
  return backup;
}

/** Keep a copy of a file another program is about to rewrite; undefined when it is absent. */
export function backupFile(path: string): string | undefined {
  const previous = readIfPresent(path);
  return previous === undefined ? undefined : writeBackup(path, previous);
}

function readIfPresent(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Create `<path>.bak-<timestamp>[-n]` exclusively, owner-only from the moment it exists. */
function writeBackup(path: string, data: Buffer): string {
  const base = `${path}.bak-${timestamp()}`;
  for (let n = 0; ; n += 1) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    let fd: number;
    try {
      fd = openSync(candidate, "wx", PRIVATE_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      fchmodSync(fd, PRIVATE_FILE);
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    return candidate;
  }
}

/**
 * Write `content` to `path`. With `mode`, the file is narrowed on its open descriptor before any
 * byte is written: `openSync`'s mode applies only to a new file, and an existing config would
 * otherwise keep group and other access.
 */
function writeThroughDescriptor(path: string, content: string, mode?: number): void {
  const fd = openSync(path, "w", mode ?? 0o666);
  try {
    if (mode !== undefined) fchmodSync(fd, mode);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

function timestamp(): string {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** OpenCode: `{ "mcp": { "jev": { "type": "local", "command": [...], "environment": {...} } } }` */
export function upsertOpencodeMcp(
  configPath: string,
  spec: McpServerSpec,
  options: { dryRun?: boolean } = {},
): WriteOutcome {
  const config = readJsonFile(configPath);
  const entry: Record<string, unknown> = {
    type: "local",
    command: [spec.command, ...spec.args],
    enabled: true,
    ...(Object.keys(spec.env).length ? { environment: spec.env } : {}),
  };
  const mcp = (config.mcp as Record<string, unknown> | undefined) ?? {};
  if (deepEqual(mcp[MCP_SERVER_KEY], entry)) return { changed: false };
  const replaced = MCP_SERVER_KEY in mcp ? { updated: true } : {};
  if (options.dryRun) return { changed: true, planned: true, ...replaced };
  const next = {
    ...(config.$schema ? {} : { $schema: "https://opencode.ai/config.json" }),
    ...config,
    mcp: { ...mcp, [MCP_SERVER_KEY]: entry },
  };
  const backup = writeFileWithBackup(configPath, `${JSON.stringify(next, null, 2)}\n`, {
    secret: holdsSecret(spec.env),
  });
  return { changed: true, ...replaced, ...(backup ? { backup } : {}) };
}

/** The launch command a JSON config registers for the server, or undefined when absent. */
export function mcpEntryCommand(
  configPath: string,
  root: "mcp" | "mcpServers",
): string[] | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const servers = readJsonFile(configPath)[root];
    if (!servers || typeof servers !== "object") return undefined;
    const entry = (servers as Record<string, unknown>)[MCP_SERVER_KEY];
    if (!entry || typeof entry !== "object") return undefined;
    const { command, args } = entry as { command?: unknown; args?: unknown };
    if (Array.isArray(command)) return command.map(String);
    if (typeof command !== "string") return undefined;
    return [command, ...(Array.isArray(args) ? args.map(String) : [])];
  } catch {
    return undefined;
  }
}

/** The environment an existing `jev` entry hands the server, or undefined when there is none. */
export function mcpEntryEnv(
  configPath: string,
  root: "mcp" | "mcpServers",
): Record<string, string> | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const servers = readJsonFile(configPath)[root];
    const entry = (servers as Record<string, unknown> | undefined)?.[MCP_SERVER_KEY];
    if (!entry || typeof entry !== "object") return undefined;
    const record = entry as { env?: unknown; environment?: unknown };
    const env = root === "mcp" ? record.environment : record.env;
    if (!env || typeof env !== "object") return undefined;
    return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, String(value)]));
  } catch {
    return undefined;
  }
}

/** Claude Code project scope and generic clients: `{ "mcpServers": { "jev": { command, args, env } } }` */
export function upsertMcpServersJson(
  configPath: string,
  spec: McpServerSpec,
  options: { dryRun?: boolean } = {},
): WriteOutcome {
  const config = readJsonFile(configPath);
  const entry: Record<string, unknown> = {
    command: spec.command,
    args: spec.args,
    ...(Object.keys(spec.env).length ? { env: spec.env } : {}),
  };
  const servers = (config.mcpServers as Record<string, unknown> | undefined) ?? {};
  if (deepEqual(servers[MCP_SERVER_KEY], entry)) return { changed: false };
  const replaced = MCP_SERVER_KEY in servers ? { updated: true } : {};
  if (options.dryRun) return { changed: true, planned: true, ...replaced };
  const next = { ...config, mcpServers: { ...servers, [MCP_SERVER_KEY]: entry } };
  const backup = writeFileWithBackup(configPath, `${JSON.stringify(next, null, 2)}\n`, {
    secret: holdsSecret(spec.env),
  });
  return { changed: true, ...replaced, ...(backup ? { backup } : {}) };
}

const CODEX_TABLE = `[mcp_servers.${MCP_SERVER_KEY}]`;
const CODEX_ENV_TABLE = `[mcp_servers.${MCP_SERVER_KEY}.env]`;

/** Split on either line ending; callers re-join with the file's own. */
function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** A table header without its quotes, spaces, and comment; undefined for any other line. */
function tableHeader(line: string): string | undefined {
  const text = line.trim();
  if (!text.startsWith("[")) return undefined;
  const header = /^(\[[^\]#]*\])\s*(?:#.*)?$/.exec(text)?.[1];
  return header?.replace(/["'\s]/g, "") ?? text;
}

interface TomlSection {
  header: string;
  start: number;
  end: number;
}

/**
 * Our table and its env sub-table inside a config.toml, each up to the next header. TOML lets
 * them come in either order with other tables between, and refuses a table declared twice, so a
 * rewrite has to find both wherever they are.
 */
function codexServerSections(lines: readonly string[]): TomlSection[] {
  const sections: TomlSection[] = [];
  lines.forEach((line, index) => {
    const header = tableHeader(line);
    if (!header) return;
    const open = sections.at(-1);
    if (open) open.end = index;
    sections.push({ header, start: index, end: lines.length });
  });
  return sections
    .filter(({ header }) => header === CODEX_TABLE || header === CODEX_ENV_TABLE)
    .map((section) => ({ ...section, end: beforeTrailingComment(lines, section) }));
}

/** A comment right above the next table belongs to that table, so a rewrite must leave it. */
function beforeTrailingComment(lines: readonly string[], { start, end }: TomlSection): number {
  let comment = end;
  for (let index = end - 1; index > start; index -= 1) {
    const line = (lines[index] ?? "").trim();
    if (line.startsWith("#")) comment = index;
    else if (line !== "") break;
  }
  return comment;
}

function codexSectionLines(lines: readonly string[], table: string): string[] | undefined {
  const section = codexServerSections(lines).find(({ header }) => header === table);
  return section && lines.slice(section.start + 1, section.end);
}

/**
 * The launch command our Codex table registers, or undefined when the table is absent. Values
 * are read as JSON literals, which covers what this tool and the codex CLI write (double-quoted
 * strings on one line); a hand-edited table with single quotes or comments reads as absent.
 */
export function codexTomlServerCommand(configPath: string): string[] | undefined {
  if (!existsSync(configPath)) return undefined;
  const lines = splitLines(readFileSync(configPath, "utf8"));
  const block = codexSectionLines(lines, CODEX_TABLE)?.join("\n");
  if (block === undefined) return undefined;
  const command = /^command\s*=\s*("(?:[^"\\]|\\.)*")\s*$/m.exec(block)?.[1];
  const args = /^args\s*=\s*(\[[^\]]*\])\s*$/m.exec(block)?.[1];
  if (!command) return undefined;
  try {
    const parsedArgs = args ? (JSON.parse(args) as unknown[]).map(String) : [];
    return [String(JSON.parse(command)), ...parsedArgs];
  } catch {
    return undefined;
  }
}

const TOML_PAIR = /(?:"([A-Za-z0-9_]+)"|([A-Za-z0-9_]+))\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g;

/**
 * The environment our Codex entry hands the server, or undefined when there is none: from its
 * env sub-table, an inline table, or dotted `env.NAME` keys. Reads the strings this tool and the
 * codex CLI write, and single-quoted ones; anything else is skipped.
 */
export function codexTomlServerEnv(configPath: string): Record<string, string> | undefined {
  if (!existsSync(configPath)) return undefined;
  const lines = splitLines(readFileSync(configPath, "utf8"));
  const main = (codexSectionLines(lines, CODEX_TABLE) ?? []).map((line) => line.trim());
  const inline = main
    .filter((line) => /^env\s*=\s*\{/.test(line))
    .flatMap((line) => tomlPairs(line));
  const single = [
    ...main
      .filter((line) => /^env\s*\./.test(line))
      .map((line) => line.replace(/^env\s*\.\s*/, "")),
    ...(codexSectionLines(lines, CODEX_ENV_TABLE) ?? []).map((line) => line.trim()),
  ].flatMap((line) => (line.startsWith("#") ? [] : tomlPairs(line).slice(0, 1)));
  const pairs = [...inline, ...single];
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}

function tomlPairs(line: string): Array<[string, string]> {
  return [...line.matchAll(TOML_PAIR)].flatMap(([, quotedName, bareName, literal = ""]) => {
    const value = tomlString(literal);
    return value === undefined ? [] : [[quotedName ?? bareName ?? "", value] as [string, string]];
  });
}

/** A one-line TOML string: literal in single quotes, else read as JSON, which covers basic ones. */
function tomlString(literal: string): string | undefined {
  if (literal.startsWith("'")) return literal.slice(1, -1);
  try {
    return String(JSON.parse(literal));
  } catch {
    return undefined;
  }
}

/** Render the TOML block Codex expects. Strings are JSON-escaped, which TOML basic strings accept. */
export function codexTomlBlock(spec: McpServerSpec): string {
  const lines = [
    `[mcp_servers.${MCP_SERVER_KEY}]`,
    `command = ${JSON.stringify(spec.command)}`,
    `args = [${spec.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  ];
  if (Object.keys(spec.env).length) {
    lines.push("", `[mcp_servers.${MCP_SERVER_KEY}.env]`);
    for (const [key, value] of Object.entries(spec.env)) {
      lines.push(`${key} = ${JSON.stringify(value)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Codex (fallback when the `codex` CLI is unavailable): append our table, or replace it in
 * place when it exists with a different command, leaving every other table untouched.
 */
export function upsertCodexToml(
  configPath: string,
  spec: McpServerSpec,
  options: { dryRun?: boolean } = {},
): WriteOutcome {
  const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const block = codexTomlBlock(spec);
  const lines = splitLines(existing);
  const ours = codexServerSections(lines);
  const [first] = ours;
  if (first) {
    const current = ours.flatMap(({ start, end }) => lines.slice(start, end)).join("\n");
    if (current.trim() === block.trim()) return { changed: false };
    if (options.dryRun) return { changed: true, planned: true, updated: true };
    const isOurs = (index: number) => ours.some(({ start, end }) => index >= start && index < end);
    const next = lines
      .flatMap((line, index) => {
        if (index === first.start) return [...block.trimEnd().split("\n"), ""];
        return isOurs(index) ? [] : [line];
      })
      .join(eol);
    const backup = writeFileWithBackup(configPath, next, { secret: holdsSecret(spec.env) });
    return { changed: true, updated: true, ...(backup ? { backup } : {}) };
  }
  if (options.dryRun) return { changed: true, planned: true };
  const blank = `${eol}${eol}`;
  const separator =
    existing === "" || existing.endsWith(blank) ? "" : existing.endsWith(eol) ? eol : blank;
  const appended = block.split("\n").join(eol);
  const backup = writeFileWithBackup(configPath, `${existing}${separator}${appended}`, {
    secret: holdsSecret(spec.env),
  });
  return { changed: true, ...(backup ? { backup } : {}) };
}

export function codexTomlHasServer(configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  return codexSectionLines(splitLines(readFileSync(configPath, "utf8")), CODEX_TABLE) !== undefined;
}

/**
 * Pi records packages in settings.json. Match ours by source substring (npm or git specs),
 * or, for a local path entry, by the package name in its package.json.
 */
export function piSettingsHasPackage(
  settingsPath: string,
  needle: string,
  packageName?: string,
): boolean {
  if (!existsSync(settingsPath)) return false;
  try {
    const settings = readJsonFile(settingsPath);
    const packages = Array.isArray(settings.packages) ? settings.packages : [];
    return packages.some((entry) => {
      const source = typeof entry === "string" ? entry : (entry as { source?: unknown })?.source;
      if (typeof source !== "string") return false;
      if (source.includes(needle)) return true;
      if (!packageName || /^(npm|git):/.test(source) || /^[a-z]+:\/\//.test(source)) return false;
      return localPackageName(resolve(dirname(settingsPath), source)) === packageName;
    });
  } catch {
    return false;
  }
}

function localPackageName(dir: string): string | undefined {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return undefined;
  try {
    return (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name;
  } catch {
    return undefined;
  }
}

export function jsonHasMcpEntry(configPath: string, root: "mcp" | "mcpServers"): boolean {
  if (!existsSync(configPath)) return false;
  try {
    const config = readJsonFile(configPath);
    const servers = config[root];
    return !!servers && typeof servers === "object" && MCP_SERVER_KEY in (servers as object);
  } catch {
    return false;
  }
}
