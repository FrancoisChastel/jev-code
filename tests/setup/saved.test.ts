import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codexTomlBlock, codexTomlServerEnv } from "../../src/setup/configs.js";
import type { Exec } from "../../src/setup/exec.js";
import { runSetup } from "../../src/setup/index.js";
import { PACKAGE_NAME, VERSION } from "../../src/version.js";

const KEY = "ts_saved_only_here";
const OLD = ["-y", `${PACKAGE_NAME}@0.4.0`, "mcp"];
const PINNED = `${PACKAGE_NAME}@${VERSION}`;
const SAVED = { TYPESAFE_API_KEY: KEY, TYPESAFE_BASE_URL: "https://gw.example.com" };

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "jev-saved-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    home,
    cwd,
    codex: join(home, ".codex", "config.toml"),
    opencode: join(home, ".config", "opencode", "opencode.json"),
  };
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const opencodeEntry = (environment: Record<string, string>) =>
  JSON.stringify({ mcp: { jev: { type: "local", command: ["npx", ...OLD], environment } } });
const claudeEntry = (env: Record<string, string>) =>
  JSON.stringify({ mcpServers: { jev: { type: "stdio", command: "npx", args: OLD, env } } });
const quiet = { skill: false, which: () => null } as const;

/** A harness CLI that lists an older entry and accepts whatever it is asked to add. */
function listingExec(scope = "User config") {
  const added: string[][] = [];
  const exec: Exec = async (_command, args) => {
    if (args[1] === "add") added.push([...args]);
    const stdout =
      args[1] === "get"
        ? `jev:\n  Scope: ${scope}\n  Command: npx\n  Args: ${OLD.join(" ")}\n`
        : "";
    return { code: 0, stdout, stderr: "" };
  };
  return { exec, added };
}

describe("setup without a key in the shell", () => {
  it("moves the pin and keeps the saved environment in files it writes itself", async () => {
    const box = sandbox();
    writeFileSync(box.codex, codexTomlBlock({ command: "npx", args: OLD, env: SAVED }));
    writeFileSync(box.opencode, opencodeEntry(SAVED));
    const report = await runSetup({ ...box, ...quiet, harnesses: ["codex", "opencode"], env: {} });
    expect(readFileSync(box.codex, "utf8")).toContain(PINNED);
    expect(codexTomlServerEnv(box.codex)).toEqual(SAVED);
    expect(json(box.opencode).mcp.jev.command).toContain(PINNED);
    expect(json(box.opencode).mcp.jev.environment).toEqual(SAVED);
    const notes = report.notes.join(" ");
    expect(notes).toMatch(/Codex and OpenCode kept/);
    expect(notes).not.toContain("none was written");
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it("hands the saved environment back to the claude and codex CLIs", async () => {
    const box = sandbox();
    writeFileSync(join(box.home, ".claude.json"), claudeEntry(SAVED));
    writeFileSync(box.codex, codexTomlBlock({ command: "npx", args: OLD, env: SAVED }));
    const { exec, added } = listingExec();
    const report = await runSetup({
      ...box,
      skill: false,
      harnesses: ["claude", "codex"],
      env: {},
      exec,
      which: (bin) => `/usr/bin/${bin}`,
    });
    expect(added).toHaveLength(2);
    for (const args of added) {
      expect(args).toContain(`TYPESAFE_API_KEY=${KEY}`);
      expect(args).toContain("TYPESAFE_BASE_URL=https://gw.example.com");
      expect(args).toContain(PINNED);
    }
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it("reads the config directories the harness CLIs are pointed at", async () => {
    const box = sandbox();
    const claudeDir = join(box.home, "claude-alt");
    const codexDir = join(box.home, "codex-alt");
    mkdirSync(claudeDir);
    mkdirSync(codexDir);
    writeFileSync(join(claudeDir, ".claude.json"), claudeEntry(SAVED));
    writeFileSync(
      join(codexDir, "config.toml"),
      codexTomlBlock({ command: "npx", args: OLD, env: SAVED }),
    );
    const { exec, added } = listingExec();
    await runSetup({
      ...box,
      skill: false,
      harnesses: ["claude", "codex"],
      env: { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir },
      exec,
      which: (bin) => `/usr/bin/${bin}`,
    });
    expect(added.map((args) => args.includes(`TYPESAFE_API_KEY=${KEY}`))).toEqual([true, true]);
  });

  it("never combines a saved key with an address from the shell", async () => {
    const box = sandbox();
    writeFileSync(box.opencode, opencodeEntry({ TYPESAFE_API_KEY: KEY }));
    await runSetup({
      ...box,
      ...quiet,
      harnesses: ["opencode"],
      env: { TYPESAFE_BASE_URL: "https://elsewhere.example.com", JEV_CODE_PROVIDER: "openrouter" },
    });
    expect(json(box.opencode).mcp.jev.environment).toEqual({ TYPESAFE_API_KEY: KEY });
  });

  it("keeps the saved entry when the shell's own configuration is unusable", async () => {
    const box = sandbox();
    writeFileSync(box.opencode, opencodeEntry(SAVED));
    const report = await runSetup({
      ...box,
      ...quiet,
      harnesses: ["opencode"],
      env: { TYPESAFE_API_KEY: "ts_other", TYPESAFE_BASE_URL: "not a url" },
    });
    expect(json(box.opencode).mcp.jev.environment).toEqual(SAVED);
    expect(report.notes.join(" ")).toMatch(/absolute http\(s\) URL.*OpenCode kept/);
  });

  it("names a project key's variable and keeps the only copy in a backup", async () => {
    const box = sandbox();
    const file = join(box.cwd, ".mcp.json");
    writeFileSync(file, claudeEntry({ TYPESAFE_API_KEY: KEY }));
    const { exec, added } = listingExec("Project config");
    const report = await runSetup({
      ...box,
      skill: false,
      scope: "project",
      harnesses: ["claude"],
      env: {},
      exec,
      which: (bin) => `/usr/bin/${bin}`,
    });
    expect(added[0]).toContain(`TYPESAFE_API_KEY=\${TYPESAFE_API_KEY}`);
    expect(JSON.stringify(added)).not.toContain(KEY);
    const [backup] = readdirSync(box.cwd).filter((name) => name.startsWith(".mcp.json.bak-"));
    expect(readFileSync(join(box.cwd, backup ?? "missing"), "utf8")).toContain(KEY);
    expect(report.notes.join(" ")).toMatch(/export TYPESAFE_API_KEY.*backup/);
  });
});

describe("saved environments that are easy to lose or leak", () => {
  const codexOnly = { ...quiet, harnesses: ["codex" as const], env: {} };
  const count = (text: string, part: string) => text.split(part).length - 1;

  it.each([
    [
      "after another table",
      `[mcp_servers.jev]\ncommand = "npx"\nargs = ["old"]\n\n[other]\nx = 1\n\n[mcp_servers.jev.env] # mine\nTYPESAFE_API_KEY = "${KEY}"\n\n# about last\n[last]\ny = 2\n`,
    ],
    [
      "before another table",
      `[mcp_servers.jev.env]\nTYPESAFE_API_KEY = "${KEY}"\n\n[other]\nx = 1\n\n[mcp_servers."jev"] # mine\ncommand = "npx"\nargs = ["old"]\n\n# about last\n[last]\ny = 2\n`,
    ],
    [
      "as dotted keys",
      `[other]\nx = 1\n\n[mcp_servers.jev]\ncommand = "npx"\nargs = ["old"]\nenv.TYPESAFE_API_KEY = "${KEY}"\n\n# about last\n[last]\ny = 2\n`,
    ],
  ])("writes each Codex table once when the env sits %s", async (_where, config) => {
    for (const text of [config, config.replaceAll("\n", "\r\n")]) {
      const box = sandbox();
      writeFileSync(box.codex, text);
      await runSetup({ ...box, ...codexOnly });
      const after = readFileSync(box.codex, "utf8");
      expect(count(after, "[mcp_servers.jev]")).toBe(1);
      expect(count(after, "[mcp_servers.jev.env]")).toBe(1);
      expect(count(after, KEY)).toBe(1);
      expect(after).not.toContain('mcp_servers."jev"');
      expect(after).toContain(PINNED);
      for (const kept of ["[other]", "x = 1", "# about last", "[last]", "y = 2"])
        expect(after).toContain(kept);
      expect(codexTomlServerEnv(box.codex)).toEqual({ TYPESAFE_API_KEY: KEY });
      const again = await runSetup({ ...box, ...codexOnly });
      expect(again.actions[0]?.status).toBe("unchanged");
    }
  });

  /** `claude` refuses a duplicate, removes the old entry, then does as `readd` says. */
  async function replaceInClaude(readd: number) {
    const box = sandbox();
    const file = join(box.home, ".claude.json");
    writeFileSync(file, claudeEntry(SAVED));
    let adds = 0;
    const exec: Exec = async (_command, args) => {
      if (args[1] === "get")
        return { code: 0, stdout: "Scope: User config\nCommand: npx\nArgs: old\n", stderr: "" };
      if (args[1] === "remove") writeFileSync(file, "{}");
      if (args[1] !== "add") return { code: 0, stdout: "", stderr: "" };
      adds += 1;
      return adds === 1
        ? { code: 1, stdout: "", stderr: "jev already exists" }
        : { code: readd, stdout: "", stderr: readd ? "disk full" : "" };
    };
    const report = await runSetup({
      ...box,
      skill: false,
      harnesses: ["claude"],
      env: {},
      exec,
      which: (bin) => `/usr/bin/${bin}`,
    });
    const backups = readdirSync(box.home).filter((name) => name.startsWith(".claude.json.bak-"));
    return { box, report, backups };
  }

  it("leaves a backup when claude drops the old entry and cannot add the new one", async () => {
    const { box, report, backups } = await replaceInClaude(1);
    expect(report.actions[0]?.status).toBe("failed");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(box.home, backups[0] ?? ""), "utf8")).toContain(KEY);
    expect(report.actions[0]?.detail).toContain(backups[0]);
    expect(report.notes.join(" ")).not.toContain("kept");
  });

  it("leaves no extra copy of the key when claude succeeds", async () => {
    const { report, backups } = await replaceInClaude(0);
    expect(report.actions[0]?.status).toBe("updated");
    expect(backups).toEqual([]);
  });

  it("prints no saved value it does not know to be harmless", async () => {
    const box = sandbox();
    const proxy = "http://user:pw@proxy.example.com";
    const env = {
      ...SAVED,
      HTTPS_PROXY: proxy,
      "npm_config_//r/:_authToken": "npm_hidden_token",
      OLLAMA_HOST: "https://box.example.com/path_token",
    };
    writeFileSync(join(box.home, ".claude.json"), claudeEntry(env));
    const base = { ...box, skill: false, harnesses: ["claude" as const], env: {} };
    const echo: Exec = async (_command, args) => ({ code: 1, stdout: args.join(" "), stderr: "" });
    const found = (bin: string) => `/usr/bin/${bin}`;
    const reports = [
      await runSetup({ ...base, dryRun: true, which: found }),
      await runSetup({ ...base, which: () => null }),
      await runSetup({ ...base, which: found, exec: echo }),
    ];
    for (const hidden of ["user:pw", "npm_hidden_token", "path_token"]) {
      expect(JSON.stringify(reports)).not.toContain(hidden);
    }
    expect(JSON.stringify(reports)).not.toContain(KEY);
    expect(reports[0]?.actions[0]?.detail).toContain("TYPESAFE_BASE_URL=https://gw.example.com");
    expect(reports[1]?.notes.join(" ")).not.toContain("kept");
  });

  it("keeps a project reference to another variable, and says where requests go", async () => {
    const box = sandbox();
    const file = join(box.cwd, "opencode.json");
    const env = {
      TYPESAFE_API_KEY: "{env:WORK_KEY}",
      TYPESAFE_BASE_URL: "https://gw.example.com/a",
    };
    writeFileSync(file, opencodeEntry(env));
    const report = await runSetup({
      ...box,
      ...quiet,
      scope: "project",
      harnesses: ["opencode"],
      env: {},
    });
    expect(json(file).mcp.jev.environment).toEqual(env);
    expect(report.notes.join(" ")).toContain("https://gw.example.com");
    expect(report.notes.join(" ")).not.toContain("no longer hold");
  });
});

describe("setup that should replace the saved environment", () => {
  it("uses the shell's key when there is one", async () => {
    const box = sandbox();
    writeFileSync(box.opencode, opencodeEntry(SAVED));
    await runSetup({
      ...box,
      ...quiet,
      harnesses: ["opencode"],
      env: { TYPESAFE_API_KEY: "ts_new" },
    });
    expect(json(box.opencode).mcp.jev.environment).toEqual({ TYPESAFE_API_KEY: "ts_new" });
  });

  it("uses a keyless host the shell names", async () => {
    const box = sandbox();
    writeFileSync(box.opencode, opencodeEntry(SAVED));
    await runSetup({
      ...box,
      ...quiet,
      harnesses: ["opencode"],
      env: { JEV_CODE_PROVIDER: "ollama" },
    });
    expect(json(box.opencode).mcp.jev.environment).toEqual({ JEV_CODE_PROVIDER: "ollama" });
  });

  it("drops the key with --no-env", async () => {
    const box = sandbox();
    writeFileSync(box.opencode, opencodeEntry(SAVED));
    await runSetup({ ...box, ...quiet, harnesses: ["opencode"], env: {}, bakeEnv: false });
    expect(readFileSync(box.opencode, "utf8")).not.toContain(KEY);
  });
});

describe("codexTomlServerEnv", () => {
  it("reads table, inline, and single-quoted values, and nothing from other servers", () => {
    const { codex } = sandbox();
    expect(codexTomlServerEnv(codex)).toBeUndefined();
    writeFileSync(
      codex,
      `[mcp_servers.other.env]\nX = "no"\n\n[mcp_servers.jev]\ncommand = "npx"\nenv = { A = "1", "B" = 'two' }\n`,
    );
    expect(codexTomlServerEnv(codex)).toEqual({ A: "1", B: "two" });
    writeFileSync(
      codex,
      `[mcp_servers.jev]\ncommand = "npx"\n\n[other]\nY = "no"\n\n[mcp_servers.jev.env]\n# K = "old"\nK = "a\\"b" # note\nS = 's'\n\n[last]\nZ = "no"\n`,
    );
    expect(codexTomlServerEnv(codex)).toEqual({ K: 'a"b', S: "s" });
  });
});
