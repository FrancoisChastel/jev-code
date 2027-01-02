import { join } from "node:path";
import { describeConfig } from "../core/config.js";
import { codexTomlServerEnv, mcpEntryEnv } from "./configs.js";
import type { Which } from "./exec.js";
import type { Harness } from "./harnesses.js";

interface SavedEnvOptions {
  scope: "user" | "project";
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  which: Which;
}

/** True when the shell alone says which host to use: a key that fits, or a keyless host. */
export function shellNamesHost(env: NodeJS.ProcessEnv): boolean {
  return describeConfig(env).provider !== undefined;
}

/** Where the claude CLI keeps user-scope servers. */
export function claudeUserConfig(home: string, env: NodeJS.ProcessEnv): string {
  return join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

/**
 * The environment a harness already hands the server, or undefined when there is none to keep.
 * It may be the only copy of a key pasted into an earlier setup, so setup carries it over when
 * the shell names no host. It is kept whole and never merged with the shell's variables: a
 * saved key next to an address from the shell would be a key sent to a host it is not for.
 */
export function savedServerEnv(
  harness: Harness,
  options: SavedEnvOptions,
): Record<string, string> | undefined {
  const env = readServerEnv(harness, options);
  return env && Object.keys(env).length ? env : undefined;
}

function readServerEnv(
  harness: Harness,
  { scope, home, cwd, env, which }: SavedEnvOptions,
): Record<string, string> | undefined {
  switch (harness) {
    case "claude":
      return scope === "project"
        ? mcpEntryEnv(join(cwd, ".mcp.json"), "mcpServers")
        : mcpEntryEnv(claudeUserConfig(home, env), "mcpServers");
    case "codex": {
      // Only the codex CLI follows CODEX_HOME; without it, setup edits ~/.codex itself.
      const dir = (which("codex") && env.CODEX_HOME) || join(home, ".codex");
      return codexTomlServerEnv(join(dir, "config.toml"));
    }
    case "opencode":
      return scope === "project"
        ? mcpEntryEnv(join(cwd, "opencode.json"), "mcp")
        : mcpEntryEnv(join(home, ".config", "opencode", "opencode.json"), "mcp");
    case "pi":
      return undefined;
  }
}
