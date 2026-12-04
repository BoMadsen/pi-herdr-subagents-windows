import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import register from "../pi-extension/subagents/index.ts";

test("Pi tool policy follows the saved session across repeated resumes", async (t) => {
  const windows = process.platform === "win32";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-resume-policy-")));
  const agentDir = join(root, "agent");
  const alias = join(root, "agent-link");
  const observed = join(root, "child-env");
  const previousCwd = process.cwd();
  const fixtureEnv = {
    PI_CODING_AGENT_DIR: alias,
    PI_SUBAGENT_BACKEND: "herdr-core",
    PI_DENY_TOOLS: "",
    PI_SUBAGENT_ID: "",
    PI_SUBAGENT_AGENT: "",
    HC_TERMINAL_ID: "fixture-parent",
    HC_SOCKET: join(root, "core.sock"),
    PATH: [root, ...(windows ? [join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0")] : ["/usr/bin", "/bin"])].join(delimiter),
    POLICY_LOG: observed,
    POLICY_FIXTURE: fileURLToPath(new URL("./fixtures/resume-policy.cjs", import.meta.url)),
    POLICY_NODE: process.execPath,
  };
  const previous = Object.keys(fixtureEnv).map(key => [key, process.env[key]] as const);
  const handlers = new Map();
  t.after(() => {
    try { handlers.get("session_shutdown")?.({ reason: "quit" }, ctx); }
    finally {
      process.chdir(previousCwd);
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  Object.assign(process.env, fixtureEnv);
  process.chdir(root);
  mkdirSync(agentDir);
  symlinkSync(agentDir, alias, windows ? "junction" : "dir");

  // execFileSync requires a native hc.exe on Windows. Use Node itself: its
  // --version probe succeeds and `hc run ...` executes the local `run` script.
  if (windows) copyFileSync(process.execPath, join(root, "hc.exe"));
  else symlinkSync(process.execPath, join(root, "hc"));
  for (const command of ["run", "ls", "get", "rm"]) {
    writeFileSync(join(root, command), `require(process.env.POLICY_FIXTURE)('${command}', process.argv.slice(2));\n`);
  }
  if (windows) writeFileSync(join(root, "pi.ps1"), '& $env:POLICY_NODE $env:POLICY_FIXTURE pi @args\nexit $LASTEXITCODE\n');
  else writeFileSync(join(root, "pi"), '#!/bin/sh\nexec "$POLICY_NODE" "$POLICY_FIXTURE" pi "$@"\n', { mode: 0o700 });

  const definitions = join(agentDir, "agents");
  mkdirSync(definitions, { recursive: true });
  const agent = join(definitions, "policy-fixture.md");
  writeFileSync(agent, "---\nname: policy-fixture\nsession-mode: lineage-only\ntools: read\ndeny-tools: fixture_read, fixture_write\n---\n");
  const parent = join(root, "parent.jsonl");
  writeFileSync(parent, '{"type":"session","version":3,"id":"parent"}\n');
  const entries: { type: string; customType: string; details: { jobId: string; exitCode: number } }[] = [];
  const model = { provider: "fixture", id: "fixture" };
  const ctx = {
    cwd: root,
    model,
    modelRegistry: { find: () => model, getAvailable: () => [model] },
    sessionManager: { getSessionFile: () => parent, getSessionDir: () => root, getSessionId: () => "parent", getEntries: () => entries },
    isIdle: () => true, hasPendingMessages: () => false,
  };
  const tools = new Map();
  function start() {
    tools.clear();
    handlers.clear();
    register({
      registerTool(tool) { tools.set(tool.name, tool); },
      on(event, handler) { handlers.set(event, handler); },
      getThinkingLevel: () => "off", registerCommand() {}, registerMessageRenderer() {},
      sendMessage(message) { entries.push({ ...message, type: "custom_message" }); },
    } as any);
    handlers.get("session_start")({ reason: "startup" }, ctx);
  }
  start();
  const call = (name: string, params: object) => tools.get(name).execute("fixture", params, undefined, undefined, ctx);
  async function launch(name: string, params: object) {
    const result = await call(name, params);
    assert.equal(result.details.status, "started", result.content[0].text);
    // Do not race a previous job's watcher, cleanup, or result delivery on resume.
    await t.waitFor(() => {
      const receipt = entries.find(e => e.customType === "subagent_result" && e.details.jobId === result.details.id);
      assert.ok(receipt, `Missing outbox result for ${result.details.id}`);
    }, { timeout: 10_000 });
    assert.equal(entries.find(e => e.details.jobId === result.details.id)!.details.exitCode, 0);
    return result.details;
  }
  const first = await launch("subagent", { name: "First", model: "fixture/fixture", agent: "policy-fixture", task: "fixture" });
  const sessionPath = first.sessionFile;
  assert.ok(sessionPath.startsWith(join(agentDir, "sessions") + sep), "spawn returns the physical session path");
  const override = await launch("subagent", { name: "Override", model: "fixture/fixture", agent: "policy-fixture", tools: "bash", task: "fixture" });
  rmSync(agent);
  handlers.get("session_shutdown")({ reason: "quit" }, ctx);
  start();
  for (const path of [sessionPath, relative(root, sessionPath), join(alias, relative(agentDir, sessionPath))]) {
    await launch("subagent_resume", { name: "Renamed", sessionPath: path });
  }
  await launch("subagent_resume", { sessionPath: override.sessionFile });
  const launches = () => readFileSync(observed, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const read = { session: sessionPath, denied: ["fixture_read", "fixture_write"], allowed: "read,caller_ping,subagent_done" };
  const bash = { ...read, session: override.sessionFile, allowed: "bash,caller_ping,subagent_done" };
  assert.deepEqual(launches(), [read, bash, read, read, read, bash]);

  async function assertPolicyError(path: string) {
    const runLog = `${observed}.runs`;
    const before = readFileSync(runLog, "utf8");
    const result = await call("subagent_resume", { sessionPath: path });
    assert.ok(result.details.error);
    assert.match(result.content[0].text, /policy/i);
    assert.equal(readFileSync(runLog, "utf8"), before, "policy error must stop before a terminal is launched");
  }
  await assertPolicyError(parent);

  const unrestricted = await launch("subagent", { model: "fixture/fixture", name: "Unrestricted", task: "fixture", fork: true });
  await launch("subagent_resume", { sessionPath: unrestricted.sessionFile });
  const noPolicy = { session: unrestricted.sessionFile, denied: [], allowed: "default" };
  assert.deepEqual(launches().slice(-2), [noPolicy, noPolicy]);

  process.env.PI_SUBAGENT_ID = "fixture-caller";
  process.env.PI_DENY_TOOLS = "fixture_current";
  await launch("subagent_resume", { sessionPath });
  assert.deepEqual(launches().at(-1), { ...read, denied: ["fixture_current", ...read.denied] });

  writeFileSync(`${sessionPath}.tool-policy.json`, "{");
  await assertPolicyError(sessionPath);
  writeFileSync(`${sessionPath}.tool-policy.json`, JSON.stringify({ version: 1, sessionPath, denyTools: [] }));
  await assertPolicyError(sessionPath);
  writeFileSync(`${sessionPath}.tool-policy.json`, JSON.stringify({ version: 2, sessionPath, denyTools: [] }));
  await assertPolicyError(sessionPath);
});
