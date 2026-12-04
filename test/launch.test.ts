import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launchInNewPane, resolveLaunchCwd } from "../pi-extension/subagents/launch.ts";
import { createCommandShell } from "../pi-extension/subagents/terminal.ts";

test("launch cwd accepts absolute and relative directories, but not files or missing paths", (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-launch-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, "O'Brien [work]");
  mkdirSync(project);
  assert.equal(resolveLaunchCwd(base), base);
  assert.equal(resolveLaunchCwd(base, "O'Brien [work]"), project);
  assert.equal(resolveLaunchCwd(project, project), project);
  if (process.platform === "win32") assert.equal(resolveLaunchCwd(project, project.replaceAll("\\", "/")), project);
  writeFileSync(join(base, "file"), "not a directory");
  assert.throws(() => resolveLaunchCwd(base, "file"), /not an existing directory/);
  assert.throws(() => resolveLaunchCwd(base, "missing"), /not an existing directory/);
});

test("launch rollback closes only the allocated pane and preserves the dispatch error", async () => {
  const calls: string[] = [];
  const panes = {
    create: () => "new-pane",
    close: (surface: string) => { calls.push(`close ${surface}`); },
    setTask: (surface: string) => { calls.push(`task ${surface}`); },
  };
  const error = new Error("pane run failed");
  await assert.rejects(launchInNewPane("child", "work", 0, () => { throw error; }, panes), (err) => err === error);
  assert.deepEqual(calls, ["task new-pane", "close new-pane"]);
  calls.length = 0;
  assert.deepEqual(await launchInNewPane("child", undefined, 0, () => "ok", panes), { surface: "new-pane", result: "ok" });
  assert.deepEqual(calls, []);
});

test("PowerShell fails before the child executes and reports a nonzero completion", { skip: process.platform !== "win32" }, (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-launch-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const shell = createCommandShell("powershell");
  const run = (command: string) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", shell.withCompletionSentinel(command)], { encoding: "utf8" });
  const failure = run(shell.withCwd("Write-Output 'child executed'", join(base, "O'Brien [missing]")));
  assert.equal(failure.status, 1, failure.stderr);
  assert.match(failure.stdout, /__SUBAGENT_DONE_1__/);
  assert.doesNotMatch(failure.stdout, /child executed/);
  const native = run(shell.withCwd("cmd.exe /c exit 17", base));
  assert.equal(native.status, 17, native.stderr);
  assert.match(native.stdout, /__SUBAGENT_DONE_17__/);
});
