import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliverJob, finalizeJob, readJobs, saveJob, type Job, type ResultMessage } from '../pi-extension/subagents/outbox.ts';
import extension, { __test__ } from '../pi-extension/subagents/index.ts';
import { createLifecycle } from '../pi-extension/subagents/lifecycle.ts';

const message: ResultMessage = { customType: 'subagent_result', content: 'Provider overloaded', display: true, details: { jobId: 'job-1', surface: 'test-pane' } };
function fixture(dir: string): Job<object> {
  const owner = { sessionFile: join(dir, 'parent.jsonl'), sessionId: 'parent', directory: join(dir, 'artifacts', 'parent', 'subagent-jobs') };
  return { version: 1, id: 'job-1', owner, running: { id: 'job-1' } };
}

it('stores original failure before cleanup, and reports cleanup independently', t => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const job = fixture(dir);
  finalizeJob(job, message, () => {
    assert.deepEqual(readJobs(job.owner, assert.fail)[0].result, message);
    throw new Error('Herdr unavailable');
  });
  const restored = readJobs(job.owner, assert.fail)[0];
  assert.deepEqual(restored.result, message);
  assert.match(restored.cleanup!, /test-pane.*Herdr unavailable/);
  let msg!: ResultMessage;
  deliverJob(restored, job.owner, new Set(), [], m => { msg = m; });
  assert.match(msg.content, /Provider overloaded[\s\S]*Cleanup warning:.*test-pane/);
});

it('keeps unsent and queued messages replayable; persisted receipt prevents duplicates', t => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const job = fixture(dir);
  finalizeJob(job, message, () => {});
  const queued = new Set<string>();
  assert.throws(() => deliverJob(job, job.owner, queued, [], () => { throw Error('send failed'); }));
  let calls = 0;
  const send = () => { calls++; };
  deliverJob(job, { ...job.owner, sessionFile: 'wrong' }, queued, [], send);
  assert.equal(calls, 0);
  deliverJob(job, job.owner, queued, [], send);
  deliverJob(job, job.owner, queued, [], send);
  assert.equal(calls, 1);
  const restored = readJobs(job.owner, assert.fail)[0];
  deliverJob(restored, job.owner, new Set(), [], send); // process died before queue was flushed
  assert.equal(calls, 2);
  assert.ok(deliverJob(restored, job.owner, new Set(), [{ type: 'custom_message', ...message }], send));
  assert.equal(calls, 2);
  assert.deepEqual(readJobs({ ...job.owner, sessionId: 'fork' }, assert.fail), []);
});

it('replays outbox via the real session_start handler, including ping and deduplication', t => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const job = fixture(dir);
  saveJob({ ...job, cleanup: 'closed', result: { ...message, customType: 'subagent_ping' } });
  const handlers = new Map<string, Function>();
  const entries: ResultMessage[] = [];
  let calls = 0;
  const api = { on: (event: string, handler: Function) => handlers.set(event, handler), registerCommand() {}, registerTool() {}, registerMessageRenderer() {},
    sendMessage(m: ResultMessage) { calls++; entries.push(m); } };
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => 'parent', getSessionFile: () => job.owner.sessionFile,
    getEntries: () => entries.map(m => ({ type: 'custom_message', ...m })) }, modelRegistry: { getAvailable: () => [], getAll: () => [] } };
  for (let i = 0; i < 2; i++) {
    extension(api as never);
    try { handlers.get('session_start')!({ reason: 'startup' }, ctx); }
    finally { handlers.get('session_shutdown')!({ reason: 'quit' }, ctx); }
  }
  assert.equal(calls, 1);
  assert.equal(entries[0].customType, 'subagent_ping');
});

it('watcher ignores assistant output inherited from before this run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, 'child.jsonl');
  writeFileSync(sessionFile, JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{type: 'text', text: 'old answer'}] } }) + '\n');
  const now = Date.now();
  const result = await __test__.watchSubagent({ id: 'job', name: 'child', task: '', surface: 'never-used', sessionFile, entryCountBefore: 1, startTime: now,
    runtimePlan: undefined, interactive: false, lifecycle: createLifecycle(now), completion: { reason: 'sentinel', exitCode: 1 } }, new AbortController().signal, () => {});
  assert.match(result.summary, /code 1/);
  assert.doesNotMatch(result.summary, /old answer/);
});
