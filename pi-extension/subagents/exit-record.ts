import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

// A resume can share the same session JSONL but must not reuse a previous job's
// result. New coordinators pass a job-specific file; older watchers expect .exit.
export function publishExitRecord(sessionFile: string, value: unknown): void {
  const target = process.env.PI_SUBAGENT_EXIT_FILE || `${sessionFile}.exit`;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { flush: true, mode: 0o600 });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}
