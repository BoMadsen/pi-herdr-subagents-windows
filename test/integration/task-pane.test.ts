// Real CLI/PowerShell (or Bash) smoke test; no credentials or provider calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../../pi-extension/task-pane.ts";
import { inspectHerdrPane, isHerdrAvailable } from "../../pi-extension/subagents/herdr.ts";
import { getTerminalBackend } from "../../pi-extension/subagents/terminal.ts";

test("temporary command panes close on success, command failure and timeout", { skip: process.env.HERDR_ENV !== "1" || !isHerdrAvailable() || getTerminalBackend().kind !== "herdr-tui", timeout: 60000 }, async () => {
  const events: Array<{ pane: string; closed?: boolean }> = [];
  let tool: any;
  register({ on() {}, registerTool(t: unknown) { tool = t; }, appendEntry(_: string, e: typeof events[number]) { events.push(e); } } as unknown as ExtensionAPI);
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "temporary-pane-test" } };
  const run = (command: string, timeoutSeconds: number) => tool.execute("test", { command, timeoutSeconds, label: "temporary-pane-test" }, undefined, undefined, ctx);
  assert.match((await run("echo VALIDATION_OK", 10)).content[0].text, /exited with code 0[\s\S]*VALIDATION_OK/);
  await assert.rejects(run("exit 42", 10), /exited with code 42/);
  await assert.rejects(run(process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30", 1));
  assert.equal(events.length, 6);
  for (let i = 0; i < events.length; i += 2) {
    assert.equal(events[i].pane, events[i + 1].pane);
    assert.equal(events[i + 1].closed, true);
    assert.notEqual(events[i].pane, process.env.HERDR_PANE_ID);
    assert.equal((await inspectHerdrPane(events[i].pane)).kind, "missing");
  }
});
