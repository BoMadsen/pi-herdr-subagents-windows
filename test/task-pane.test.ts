import assert from "node:assert/strict";
import { test } from "node:test";
import { inOwnedPane, outstanding, taskScripts } from "../pi-extension/task-pane.ts";

const lease = { job: "j", pane: "p", owner: "s", terminal: "t" };
test("return command result after releasing only the created lease", async () => {
  const calls: string[] = [];
  assert.equal(await inOwnedPane(lease, async () => { calls.push("run"); return 0; }, async () => { calls.push("close"); }), 0);
  assert.deepEqual(calls, ["run", "close"]);
});
test("first-run failure and failed cleanup both survive", async () => {
  await assert.rejects(inOwnedPane(lease, async () => { throw Error("bad run"); }, async () => { throw Error("offline"); }), /bad run\nCleanup failed for p \(job j\): offline/);
});
test("restart diagnostics only identify unconfirmed jobs in this session", () => {
  assert.deepEqual(outstanding([lease, { ...lease, closed: true }, { ...lease, owner: "other" }, { ...lease, job: "other job" }], "s"), [{ ...lease, job: "other job" }]);
});
test("completion marker cannot be matched in the echoed launcher or user payload", () => {
  for (const windows of [true, false]) {
    const scripts = taskScripts("exit 42", "PI_TASK_test_", "dir with ' spaces", windows);
    assert.ok(!scripts.launch.includes("PI_TASK_test_"));
    assert.ok(!scripts.payloadText.includes("PI_TASK_test_"));
    assert.ok(scripts.wrapperText.includes("PI_TASK_test_"));
  }
});
