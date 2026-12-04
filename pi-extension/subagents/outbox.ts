import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface Owner { sessionId: string; sessionFile: string; directory: string }
export interface ResultMessage {
  customType: 'subagent_result' | 'subagent_ping'; content: string; display: true;
  details: Record<string, unknown> & { jobId: string };
}
export interface Job<T> {
  version: 1; owner: Owner; id: string; running: T;
  result?: ResultMessage;
  cleanup?: 'closed' | string;
}

export function saveJob<T>(job: Job<T>): void {
  if (!/^[a-zA-Z0-9-]+$/.test(job.id)) throw new Error('Invalid subagent job ID');
  mkdirSync(job.owner.directory, { recursive: true });
  const target = join(job.owner.directory, `${job.id}.json`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(job), { mode: 0o600, flush: true });
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
}

export function readJobs<T>(owner: Owner, warn: (error: unknown) => void): Job<T>[] {
  let files: string[];
  try { files = readdirSync(owner.directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(error);
    return [];
  }
  const jobs: Job<T>[] = [];
  for (const file of files.filter(f => f.endsWith('.json'))) {
    try {
      const job = JSON.parse(readFileSync(join(owner.directory, file), 'utf8')) as Job<T>;
      if (job.version !== 1 || file !== `${job.id}.json` || !job.running ||
          job.owner.sessionFile !== owner.sessionFile || job.owner.sessionId !== owner.sessionId) continue;
      jobs.push({ ...job, owner });
    } catch (error) { warn(error); }
  }
  return jobs;
}

// A successful send only queues a steer; the durable receipt is its custom_message
// entry in the owner's session, not the return from sendMessage().
export function deliverJob<T>(job: Job<T>, active: Owner, queued: Set<string>, entries: readonly unknown[], send: (msg: ResultMessage) => void): boolean {
  if (!job.result || job.owner.sessionFile !== active.sessionFile || job.owner.sessionId !== active.sessionId) return false;
  const key = `${active.sessionFile}\0${job.id}`;
  if (entries.some(value => {
    const e = value as {type?: string; customType?: string; details?: {jobId?: string}};
    return e?.type === 'custom_message' && e.customType === job.result!.customType && e.details?.jobId === job.id;
  })) { queued.delete(key); return true; }
  if (queued.has(key)) return false;
  const warning = job.cleanup === 'closed' || job.cleanup === 'kept-open' ? undefined : job.cleanup ?? 'Panel closure was not confirmed before restart';
  const msg = warning ? { ...job.result, content: `${job.result.content}\n\nCleanup warning: ${warning}`, details: {...job.result.details, cleanupWarning: warning} } : job.result;
  queued.add(key);
  try { send(msg); } catch (error) { queued.delete(key); throw error; }
  return false;
}

export function finalizeJob<T>(job: Job<T>, message: ResultMessage, close: () => void): void {
  job.result = message;
  saveJob(job); // Never destroy the source of a result before recording it.
  try {
    if (message.details.keepOpen === true) job.cleanup = 'kept-open';
    else { close(); job.cleanup = 'closed'; }
  }
  catch (error) { job.cleanup = `Could not close pane ${message.details.surface}: ${String(error)}`; }
  saveJob(job);
}
