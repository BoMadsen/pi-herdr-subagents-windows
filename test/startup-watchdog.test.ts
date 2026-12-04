import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createSubagentActivityRecorder } from "../pi-extension/subagents/activity.ts";
import { waitForCompletion, type CompletionOptions } from "../pi-extension/subagents/completion.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-handshake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const activityFile = join(dir, "activity.json");
  const piChild = { id: "job-42", surface: "w1:p2", cwd: dir, activityFile, startupTimeoutMs: 40, stallWarningMs: 20 };
  const options: CompletionOptions = { piChild, sessionFile: join(dir, "child.jsonl"), intervalMs: 5,
    readTerminalTail: async () => "", inspectPane: async () => ({ kind: "present", agentStatus: "working", observedAt: Date.now() }) };
  return { piChild, options, recorder: createSubagentActivityRecorder({ activityFile, runningChildId: piChild.id }),
    wait: () => waitForCompletion(AbortSignal.timeout(2000), options) };
}

test("old session and another job's activity are not a startup handshake", async (t) => {
  const { options, piChild, wait } = fixture(t);
  writeFileSync(options.sessionFile!, '{"type":"session"}\n');
  createSubagentActivityRecorder({ activityFile: piChild.activityFile, runningChildId: "previous-job" }).sessionStart();
  options.readTerminalTail = async () => "\u001b[31mLauncher failed\u001b[0m";
  const result = await wait();
  assert.equal(result.reason, "error");
  for (const text of ["startup", "wrong-id", piChild.id, piChild.cwd, piChild.surface, "Launcher failed"]) {
    assert.ok(result.errorMessage?.includes(text), text);
  }
  assert.ok(!result.errorMessage?.includes("\u001b"));
});

test("a hanging Herdr read cannot prevent startup timeout", async (t) => {
  const { options, wait } = fixture(t);
  options.readTerminalTail = () => new Promise(() => {});
  assert.match((await wait()).errorMessage!, /did not acknowledge startup/);
});

test("an early shell exit is not a successful Pi launch", async (t) => {
  const { options, wait } = fixture(t);
  options.readTerminalTail = async () => "__SUBAGENT_DONE_0__";
  const result = await wait();
  assert.equal(result.exitCode, 1);
  assert.match(result.errorMessage!, /exited with code 0 before acknowledging/);
});

test("started child gets one advisory per quiet period and remains alive for eventual completion", async (t) => {
  const { recorder, options, piChild, wait } = fixture(t);
  recorder.sessionStart();
  const warnings: string[] = [];
  options.readTerminalTail = () => new Promise(() => {});
  options.piChild = { ...piChild, onStall(message) {
    warnings.push(message);
    if (warnings.length === 1) setTimeout(() => recorder.turnStart(1), piChild.stallWarningMs * 3);
    else writeFileSync(`${options.sessionFile}.exit`, '{"type":"done"}');
  } };
  assert.deepEqual(await wait(), { reason: "done", exitCode: 0 });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /last event: session_start/);
  assert.match(warnings[1], /last event: turn_start/);
});

test("abort cancels supervision even when inspection never returns", async (t) => {
  const { options } = fixture(t);
  const abort = new AbortController();
  options.inspectPane = () => new Promise(() => {});
  const waiting = waitForCompletion(abort.signal, options);
  setTimeout(() => abort.abort(), 5);
  await assert.rejects(waiting, /Aborted while waiting/);
});
