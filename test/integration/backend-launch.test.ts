import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { closeOwnedTerminal, getCommandShell, getTerminalBackend, inspectPane, isTerminalAvailable, launchOwnedSubagentTerminal } from "../../pi-extension/subagents/terminal.ts";

test("launch binds backend and surface in the native shell; cleanup requires matching identity", { skip: !isTerminalAvailable() }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-backend-O'Brien-"));
  let owned: { surface: string; terminalId: string } | undefined;
  t.after(() => {
    // On Windows a live shell can lock its cwd. Release it before removing files.
    try { if (owned) closeOwnedTerminal(owned.surface, owned.terminalId); }
    finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  const shell = getCommandShell();
  const proof = join(dir, "launch.txt");
  const { surface, terminalId } = owned = await launchOwnedSubagentTerminal({
    name: "backend-launch-test", task: "confirm launch identity", cwd: dir, layout: "tab", scriptPath: join(dir, `launch${shell.scriptExtension}`),
    command: shell.kind === "powershell"
      ? `Set-Content -LiteralPath ${shell.quote(proof)} -Value "$env:PI_SUBAGENT_BACKEND|$env:PI_SUBAGENT_SURFACE"`
      : `printf '%s|%s' "$PI_SUBAGENT_BACKEND" "$PI_SUBAGENT_SURFACE" > ${shell.quote(proof)}`,
  });
  const expected = `${getTerminalBackend().kind}|${surface}`;
  let actual = "";
  for (let i = 0; i < 100 && actual !== expected; i++) {
    await sleep(100);
    try { actual = readFileSync(proof, "utf8").trim(); } catch (e) { if (!["ENOENT", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
  }
  assert.equal(actual, expected);
  assert.throws(() => closeOwnedTerminal(surface, "not-the-owner"), /identity changed/);
  assert.equal((await inspectPane(surface)).kind, "present");
  closeOwnedTerminal(surface, terminalId);
  assert.equal((await inspectPane(surface)).kind, "missing");
});
