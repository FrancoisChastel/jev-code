import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { JevClient, SYSTEM_ONE_PATH } from "../core/client.js";
import { accountEndpointUrl, describeConfig, describeProviderInUse, ENV } from "../core/config.js";
import { errorMessage, JevApiError, JevConfigError, JevValidationError } from "../core/errors.js";
import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  type Provider,
  providerByName,
  providerForKey,
} from "../core/providers.js";
import { trimTrailing } from "../core/text.js";
import { serveStdio } from "../mcp/server.js";
import { isSecretName } from "../setup/configs.js";
import { type Exec, realExec, type Which, whichBinary } from "../setup/exec.js";
import { type Harness, parseHarness } from "../setup/harnesses.js";
import { runSetup, type SetupAction, type SetupReport } from "../setup/index.js";
import { bundledSkillDir } from "../setup/skills.js";
import { findTool, TOOL_NAMES } from "../tools/index.js";
import { PACKAGE_NAME, VERSION } from "../version.js";
import { flagBool, flagString, parseArgs } from "./args.js";
import { runDoctor } from "./doctor.js";
import { helpText } from "./help.js";
import { liveCheck } from "./live.js";
import { readLine, readSecret } from "./prompt.js";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  exec: Exec;
  which: Which;
  /** Runs the MCP stdio server; injectable so tests do not take over the process pipes. */
  serve: () => Promise<void>;
  /** Asks for a secret without echoing it; absent means setup never prompts. */
  promptSecret?: (question: string) => Promise<string>;
  /** Asks a visible question; used to confirm which host a pasted key is for. */
  promptLine?: (question: string) => Promise<string>;
  fetch?: ConstructorParameters<typeof JevClient>[0]["fetch"];
}

export const EXIT = { ok: 0, failure: 1, usage: 2 } as const;

const TOOL_COMMANDS = new Set(["classify", "check", "score", "rank", "ask"]);

function defaultIO(): CliIO {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    exec: realExec,
    which: (binary) => whichBinary(binary),
    serve: () => serveStdio(),
    promptSecret: (question) => readSecret(question),
    promptLine: (question) => readLine(question),
  };
}

/** Entry point shared by the bin and the tests. Returns the process exit code. */
export async function runCli(
  argv: readonly string[],
  overrides: Partial<CliIO> = {},
): Promise<number> {
  const io: CliIO = { ...defaultIO(), ...overrides };
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    io.stderr(`error: ${errorMessage(error)}\n`);
    return EXIT.usage;
  }
  const { command, positionals, flags } = parsed;

  if (flags.version === true || command === "version") {
    io.stdout(`${PACKAGE_NAME} ${VERSION}\n`);
    return EXIT.ok;
  }
  if (flags.help === true || command === undefined || command === "help") {
    io.stdout(helpText());
    return EXIT.ok;
  }

  try {
    switch (command) {
      case "mcp":
        await io.serve();
        return EXIT.ok;
      case "skill":
        io.stdout(`${bundledSkillDir()}\n`);
        return EXIT.ok;
      case "setup":
        return await setupCommand(positionals, flags, io);
      case "doctor": {
        const report = await runDoctor({
          env: io.env,
          home: io.home,
          cwd: io.cwd,
          exec: io.exec,
          which: io.which,
          live: flagBool(flags, "live", false),
          ...(io.fetch ? { fetch: io.fetch } : {}),
        });
        io.stdout(`${report.lines.join("\n")}\n`);
        return report.ok ? EXIT.ok : EXIT.failure;
      }
      default:
        if (TOOL_COMMANDS.has(command)) return await toolCommand(command, flags, io);
        io.stderr(`error: unknown command "${command}". Run \`jev-code help\`.\n`);
        return EXIT.usage;
    }
  } catch (error) {
    io.stderr(`error: ${errorMessage(error)}\n`);
    return error instanceof JevConfigError || error instanceof JevValidationError
      ? EXIT.usage
      : EXIT.failure;
  }
}

async function toolCommand(
  command: string,
  flags: ReturnType<typeof parseArgs>["flags"],
  io: CliIO,
): Promise<number> {
  const tool = findTool(command);
  if (!tool) {
    io.stderr(`error: no tool for "${command}". Tools: ${TOOL_NAMES.join(", ")}.\n`);
    return EXIT.usage;
  }
  const payloadText = await readPayload(flags, io);
  if (payloadText === undefined) {
    io.stderr(
      `error: no input. Pass --input <file>, --json '<payload>', or pipe JSON on stdin. Run \`jev-code help\` for the payload shape.\n`,
    );
    return EXIT.usage;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(payloadText);
  } catch (error) {
    io.stderr(`error: payload is not valid JSON: ${errorMessage(error)}\n`);
    return EXIT.usage;
  }
  const client = JevClient.fromEnv(io.env, {
    userAgent: `${PACKAGE_NAME}/${VERSION} cli`,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const result = await tool.run(client, payload);
  const pretty = flagBool(flags, "pretty", io.stdoutIsTTY);
  io.stdout(`${pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result)}\n`);
  return EXIT.ok;
}

async function readPayload(
  flags: ReturnType<typeof parseArgs>["flags"],
  io: CliIO,
): Promise<string | undefined> {
  const inline = flagString(flags, "json");
  if (inline !== undefined) return inline;
  const input = flagString(flags, "input");
  if (input !== undefined && input !== "-") return readFileSync(input, "utf8");
  if (input === "-" || !io.stdinIsTTY) {
    const text = await io.readStdin();
    return text.trim() === "" ? undefined : text;
  }
  return undefined;
}

async function setupCommand(
  positionals: string[],
  flags: ReturnType<typeof parseArgs>["flags"],
  io: CliIO,
): Promise<number> {
  const harnesses: Harness[] = [];
  for (const name of positionals) {
    const harness = parseHarness(name);
    if (!harness) {
      io.stderr(`error: unknown harness "${name}". Use claude, codex, pi, or opencode.\n`);
      return EXIT.usage;
    }
    if (!harnesses.includes(harness)) harnesses.push(harness);
  }
  const commandFlag = flagString(flags, "command");
  const dryRun = flagBool(flags, "dry-run", false);
  const tool = flagBool(flags, "tool", true);
  const pasted = await promptForKey(flags, io, { tool, dryRun });
  const env = pasted ? { ...io.env, ...pasted.env } : io.env;
  const report = await runSetup({
    harnesses,
    all: flagBool(flags, "all", false),
    scope: flagBool(flags, "project", false) ? "project" : "user",
    dryRun,
    skill: flagBool(flags, "skill", true),
    tool,
    bakeEnv: flagBool(flags, "env", true),
    ...(commandFlag ? { command: commandFlag.split(/\s+/).filter(Boolean) } : {}),
    ...(flagString(flags, "pi-source")
      ? { piSource: flagString(flags, "pi-source") as string }
      : {}),
    env,
    home: io.home,
    cwd: io.cwd,
    exec: io.exec,
    which: io.which,
  });
  io.stdout(formatSetupReport(report, io.home));
  if (pasted) io.stdout(pastedKeyAdvice(pasted.env));
  return report.actions.some((action) => action.status === "failed") ? EXIT.failure : EXIT.ok;
}

const KEY_PROMPT =
  "No API key found. Paste a key for TypeSafe or another decision API, or for a System One gateway of your own (input is hidden), or press Enter to skip and keep what is already saved: ";

/** The last menu entry: a gateway the table does not know, reached through TYPESAFE_BASE_URL. */
const OWN_GATEWAY = "gateway";
const OWN_GATEWAY_LABEL = "Other System One gateway";

/**
 * Offer to take the key interactively when setup would otherwise register a tool that
 * cannot work. Only in a terminal, only when no key is set, and never on a dry run. The user
 * says which host the key is for (key shapes are not reliable); the answer picks the variable,
 * and the result is judged like any other configuration, so a conflicting override surfaces.
 */
async function promptForKey(
  flags: ReturnType<typeof parseArgs>["flags"],
  io: CliIO,
  options: { tool: boolean; dryRun: boolean },
): Promise<{ env: Record<string, string> } | undefined> {
  if (!options.tool || options.dryRun || !flagBool(flags, "prompt", true)) return undefined;
  if (!io.stdinIsTTY || !io.promptSecret) return undefined;
  if (describeConfig(io.env).hasApiKey) return undefined;
  const key = (await io.promptSecret(KEY_PROMPT)).trim();
  if (!key) return undefined;
  const named = providerByName(io.env[ENV.provider] ?? "");
  const suggested = named && !named.keyless ? named : (providerForKey(key) ?? DEFAULT_PROVIDER);
  const host = await askHost(io, suggested);
  const env = host === OWN_GATEWAY ? await gatewayEnv(io, key) : await hostEnv(io, host, key);
  if (!env) return undefined;
  const using = describeProviderInUse(describeConfig({ ...io.env, ...env }));
  if (using) io.stdout(`${using}\n\n`);
  return { env };
}

/**
 * A pasted key is a decision, so an opt-in host gets its JEV_CODE_PROVIDER alongside. A host in
 * your own cloud account also needs its address, asked for here; nothing is stored without it,
 * or when the result is unusable.
 */
async function hostEnv(
  io: CliIO,
  provider: Provider,
  key: string,
): Promise<Record<string, string> | undefined> {
  const env: Record<string, string> = {
    [provider.keyEnv]: key,
    ...(provider.explicitOnly ? { [ENV.provider]: provider.name } : {}),
  };
  const endpoint = provider.endpoint;
  if (!endpoint) return env;
  const given = io.env[endpoint.env]?.trim();
  const answer =
    given ||
    (io.promptLine ? (await io.promptLine(`${endpoint.env} (${endpoint.example}): `)).trim() : "");
  if (!answer) {
    io.stdout(`No ${endpoint.env} given, so the key was not stored.\n\n`);
    return undefined;
  }
  // Judged on its own too: a TYPESAFE_BASE_URL in the shell would otherwise skip the check.
  try {
    accountEndpointUrl(provider, answer);
  } catch (error) {
    io.stdout(`${errorMessage(error)} The key was not stored.\n\n`);
    return undefined;
  }
  const withEndpoint = { ...env, [endpoint.env]: answer };
  const { problem } = describeConfig({ ...io.env, ...withEndpoint });
  if (problem) {
    io.stdout(`${problem} The key was not stored.\n\n`);
    return undefined;
  }
  return withEndpoint;
}

/**
 * A gateway of your own speaks the System One API at an address the table does not know, so
 * the key goes in TYPESAFE_API_KEY, the generic variable, with TYPESAFE_BASE_URL pointing at
 * the gateway, exactly as the TypeSafe SDK is configured for a proxy. The result is judged like
 * any other configuration, and nothing is stored when it is unusable (a malformed URL, say).
 */
async function gatewayEnv(io: CliIO, key: string): Promise<Record<string, string> | undefined> {
  if (!io.promptLine) return undefined;
  const answer = await io.promptLine(
    `Base URL of the gateway (the client appends ${SYSTEM_ONE_PATH}): `,
  );
  const baseUrl = trimTrailing(answer.trim(), "/");
  if (!baseUrl) {
    io.stdout("No base URL given, so the key was not stored.\n\n");
    return undefined;
  }
  // Offer the model an empty answer leads to: JEV_CODE_PROVIDER in the shell can change it.
  const offered = describeConfig({ ...io.env, [ENV.apiKey]: key, [ENV.baseUrl]: baseUrl }).model;
  const model = (await io.promptLine(`Model id on the gateway, Enter for ${offered}: `)).trim();
  const env = {
    [ENV.apiKey]: key,
    [ENV.baseUrl]: baseUrl,
    ...(model ? { [ENV.model]: model } : {}),
  };
  const { problem } = describeConfig({ ...io.env, ...env });
  if (problem) {
    io.stdout(`${problem} The key was not stored.\n\n`);
    return undefined;
  }
  return (await gatewayAnswers(io, { ...io.env, ...env }, model)) ? env : undefined;
}

/**
 * A gateway is the one host setup cannot vouch for, so it is asked one question before its key
 * is stored: the request `doctor --live` sends, without retries. A failure is the user's call,
 * since a gateway may be down now or reachable only from elsewhere.
 */
async function gatewayAnswers(
  io: CliIO,
  env: Record<string, string | undefined>,
  model: string,
): Promise<boolean> {
  try {
    const { ms, model: answered } = await liveCheck(env, {
      userAgent: `${PACKAGE_NAME}/${VERSION} setup`,
      maxRetries: 0,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
    io.stdout(`The gateway answered in ${ms} ms (${answered}).\n`);
    return true;
  } catch (error) {
    const refused = error instanceof JevApiError && [400, 404, 422].includes(error.status);
    const hint =
      refused && !model
        ? " If the gateway serves another model, run setup again and give its model id when setup asks."
        : "";
    io.stdout(`The gateway did not answer the check: ${errorMessage(error)}.${hint}\n`);
  }
  const answer = io.promptLine ? (await io.promptLine("Store the key anyway? [y/N]: ")).trim() : "";
  if (/^y(es)?$/i.test(answer)) return true;
  io.stdout("The key was not stored.\n\n");
  return false;
}

/**
 * Key shapes are not reliable, so the host is asked, with the best guess as the default. Hosts
 * that take a key are offered, plus a gateway of your own; a number, a name, or Enter answers.
 */
async function askHost(io: CliIO, suggested: Provider): Promise<Provider | typeof OWN_GATEWAY> {
  const hosts = PROVIDERS.filter((provider) => !provider.keyless);
  if (!io.promptLine) return suggested;
  const labels = [...hosts.map((provider) => provider.label), OWN_GATEWAY_LABEL];
  const menu = labels.map((label, i) => `[${i + 1}] ${label}`).join("  ");
  const answer = (
    await io.promptLine(
      `Which host is this key for? ${menu}. Number or name, Enter for ${suggested.label}: `,
    )
  )
    .trim()
    .toLowerCase();
  if (!answer) return suggested;
  const own = [String(labels.length), OWN_GATEWAY, "other", OWN_GATEWAY_LABEL.toLowerCase()];
  if (own.includes(answer)) {
    return OWN_GATEWAY;
  }
  const byNumber = hosts[Number(answer) - 1];
  const byName = hosts.find((p) => p.name === answer || p.label.toLowerCase() === answer);
  const picked = byNumber ?? byName;
  if (!picked) io.stdout(`Did not recognise "${answer}"; using ${suggested.label}.\n`);
  return picked ?? suggested;
}

function pastedKeyAdvice(env: Record<string, string>): string {
  const exports = Object.entries(env).map(([name, value]) =>
    isSecretName(name) ? `  export ${name}=...` : `  export ${name}=${value}`,
  );
  return [
    "",
    "The key went into the harness configs above. Pi and the jev-code CLI read it from your",
    `shell instead, so add ${exports.length > 1 ? "these lines" : "this line"} to your shell profile (for example ~/.zshrc), with the`,
    "key you just entered:",
    ...exports,
    "",
  ].join("\n");
}

const STATUS_LABEL: Record<SetupAction["status"], string> = {
  installed: "installed",
  updated: "updated",
  unchanged: "unchanged",
  planned: "would do",
  manual: "manual",
  failed: "FAILED",
};

export function formatSetupReport(report: SetupReport, home: string): string {
  const lines: string[] = [];
  lines.push(`jev-code setup (${report.scope} scope${report.dryRun ? ", dry run" : ""})`, "");
  const byHarness = new Map<Harness, SetupAction[]>();
  for (const action of report.actions) {
    const list = byHarness.get(action.harness) ?? [];
    list.push(action);
    byHarness.set(action.harness, list);
  }
  for (const [harness, actions] of byHarness) {
    lines.push(`  ${labelOf(harness)}`);
    for (const action of actions) {
      const detail = action.detail.startsWith(home)
        ? `~${action.detail.slice(home.length)}`
        : action.detail;
      lines.push(
        `    ${action.kind.padEnd(6)} ${STATUS_LABEL[action.status].padEnd(10)} ${detail}`,
      );
    }
  }
  if (report.notes.length) {
    lines.push("", "Notes");
    for (const note of report.notes) lines.push(`  - ${note}`);
  }
  lines.push("");
  if (report.dryRun) lines.push("Dry run: nothing was written.");
  else if (report.actions.length)
    lines.push(
      "Restart your agent (or /reload inside pi) to pick up the tool. Verify with `jev-code doctor`.",
    );
  return `${lines.join("\n")}\n`;
}

function labelOf(harness: Harness): string {
  switch (harness) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "opencode":
      return "OpenCode";
  }
}
