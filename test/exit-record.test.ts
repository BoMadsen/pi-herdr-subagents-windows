import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeOwnedSurface } from "../pi-extension/subagents/herdr.ts";
import { publishExitRecord } from "../pi-extension/subagents/exit-record.ts";
import { waitForCompletion } from "../pi-extension/subagents/completion.ts";
import { lastTurnFailure } from "../pi-extension/subagents/session.ts";

test("job exit record survives a consumer restart and ignores a previous run of the same session", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-exit-")), sessionFile = join(dir, "child.jsonl"), exitFile = join(dir, "job.exit");
  const old = process.env.PI_SUBAGENT_EXIT_FILE;
  t.after(() => { if (old === undefined) delete process.env.PI_SUBAGENT_EXIT_FILE; else process.env.PI_SUBAGENT_EXIT_FILE = old; rmSync(dir, { recursive: true, force: true }); });
  process.env.PI_SUBAGENT_EXIT_FILE = exitFile;
  writeFileSync(`${sessionFile}.exit`, '{"type":"done"}');
  publishExitRecord(sessionFile, { type: "error", errorMessage: "rate limit" });
  for (let i = 0; i < 2; i++) {
    const result = await waitForCompletion(new AbortController().signal, { sessionFile, exitFile, intervalMs: 1, readTerminalTail: async () => "__SUBAGENT_DONE_0__" });
    assert.deepEqual(result, { reason: "error", errorMessage: "rate limit", exitCode: 1 });
  }
});
test("an earlier model error must not override a successful retry", () => {
  const entry = (reason: string) => ({ type: "message", id: "x", message: { role: "assistant", stopReason: reason, errorMessage: "429" } });
  assert.equal(lastTurnFailure([entry("error")]), "429");
  assert.equal(lastTurnFailure([entry("error"), entry("stop")]), undefined);
});
test("recovery never closes a replacement terminal and tolerates a pane already gone", () => {
  const closed: string[] = [], close = (id: string) => { closed.push(id); };
  assert.throws(() => closeOwnedSurface("pane", "original", () => "other", close), /identity changed/);
  closeOwnedSurface("pane", "original", () => null, close);
  assert.deepEqual(closed, []);
  closeOwnedSurface("pane", "original", () => "original", close);
  assert.deepEqual(closed, ["pane"]);
});
