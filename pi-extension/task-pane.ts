// Finite shell jobs only. Interactive panes and long-lived services remain user-managed.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { createCommandShell, getTerminalBackend } from "./subagents/terminal.ts";

const exec = promisify(execFile);
const ENTRY = "herdr_task_pane";
type Lease = { job: string; owner: string; pane: string; terminal: string };
type Event = Lease & { closed?: boolean };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function outstanding(events: Event[], owner: string): Lease[] {
  const open = new Map<string, Lease>();
  for (const e of events) {
    if (e.owner !== owner) continue;
    if (e.closed) open.delete(e.job); else open.set(e.job, e);
  }
  return [...open.values()];
}

export async function inOwnedPane<T>(lease: Lease, work: () => Promise<T>, release: () => Promise<void>): Promise<T> {
  let value: T;
  try { value = await work(); }
  catch (error) {
    try { await release(); } catch (cleanup) {
      throw new Error(`${message(error)}\nCleanup failed for ${lease.pane} (job ${lease.job}): ${message(cleanup)}`);
    }
    throw error;
  }
  await release().catch(e => { throw new Error(`Command completed, but cleanup failed for ${lease.pane} (job ${lease.job}): ${message(e)}`); });
  return value;
}

export function taskScripts(command: string, marker: string, dir: string, windows: boolean) {
  const shell = createCommandShell(windows ? "powershell" : "posix");
  const ext = shell.scriptExtension, payload = join(dir, `command${ext}`), wrapper = join(dir, `run${ext}`);
  const run = windows ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${shell.quote(payload)}` : `bash ${shell.quote(payload)}`;
  const payloadText = windows ? `\uFEFF$ErrorActionPreference = 'Stop'\n${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }\n` : `${command}\n`;
  const wrapperText = windows ? `\uFEFF${run}\nWrite-Output ("${marker}{0}" -f $LASTEXITCODE)\n` : `${run}\nprintf '\\n${marker}%s\\n' "$?"\n`;
  return { payload, wrapper, payloadText, wrapperText, launch: windows ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${shell.quote(wrapper)}` : `bash ${shell.quote(wrapper)}` };
}

async function cli(args: string[], signal?: AbortSignal, timeout = 10000) {
  return (await exec(process.env.HERDR_BIN_PATH || "herdr", args, { encoding: "utf8", signal, timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true })).stdout;
}

export default function taskPaneExtension(pi: ExtensionAPI) {
  if (process.env.HERDR_ENV !== "1" || getTerminalBackend().kind !== "herdr-tui") return;
  pi.on("session_start", (_ev, ctx) => {
    const events = ctx.sessionManager.getEntries().flatMap(e => e.type === "custom" && e.customType === ENTRY && e.data ? [e.data as Event] : []);
    const pending = outstanding(events, ctx.sessionManager.getSessionId());
    if (pending.length) ctx.ui.notify(`Unconfirmed task-pane cleanup: ${pending.map(e => `${e.pane} (job ${e.job}, terminal ${e.terminal})`).join(", ")}. Verify identity before closing.`, "warning");
  });
  pi.registerTool({
    name: "herdr_task", label: "Temporary task pane",
    description: "Run one finite shell command in a dedicated temporary Herdr tab, return its exit status and output tail, then close only that pane. On Windows the command is PowerShell; on Unix it is Bash.",
    promptGuidelines: ["For finite test, build and validation commands use herdr_task rather than manually creating a tab and targeting its pane. Use the ordinary herdr tool for persistent servers or interactive terminals."],
    parameters: Type.Object({ label: Type.String({ minLength: 1 }), command: Type.String({ minLength: 1 }), timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400 })) }),
    async execute(_id, args, signal, onUpdate, ctx) {
      signal?.throwIfAborted();
      const job = randomUUID(), marker = `PI_TASK_${job.replace(/-/g, "").slice(0, 16)}_`;
      const workspace = process.env.HERDR_WORKSPACE_ID;
      if (!workspace) throw new Error("HERDR_WORKSPACE_ID is required to create a task pane.");
      const dir = mkdtempSync(join(tmpdir(), "pi-herdr-task-"));
      try {
        const script = taskScripts(args.command, marker, dir, process.platform === "win32");
        writeFileSync(script.payload, script.payloadText); writeFileSync(script.wrapper, script.wrapperText);
        // Do not cancel creation in flight: we need the returned pane id for rollback.
        const created = JSON.parse(await cli(["tab", "create", "--workspace", workspace, "--label", args.label, "--cwd", ctx.cwd, "--no-focus"]));
        const root = created.result?.root_pane;
        if (!root?.pane_id || !root.terminal_id || root.pane_id === process.env.HERDR_PANE_ID) throw new Error(`Unexpected root pane for job ${job}: ${JSON.stringify(root)}`);
        const lease = { job, pane: root.pane_id as string, terminal: root.terminal_id as string, owner: ctx.sessionManager.getSessionId() };
        return await inOwnedPane(lease, async () => {
          pi.appendEntry(ENTRY, lease);
          onUpdate?.({ content: [{ type: "text", text: `Running ${args.label} in ${lease.pane}` }], details: lease });
          await cli(["pane", "run", lease.pane, script.launch], signal);
          const ms = (args.timeoutSeconds ?? 900) * 1000;
          const output = await cli(["pane", "wait-output", lease.pane, "--regex", `${marker}-?[0-9]+`, "--source", "recent-unwrapped", "--timeout", String(ms)], signal, ms + 5000);
          const code = new RegExp(`${marker}(-?\\d+)`).exec(output)?.[1];
          if (code === undefined) throw new Error(`Completion marker missing for ${lease.pane}`);
          const tail = (await cli(["pane", "read", lease.pane, "--source", "recent-unwrapped", "--lines", "80"], signal)).slice(-16000);
          if (Number(code) !== 0) throw new Error(`${args.label} exited with code ${code}\n${tail}`);
          return { content: [{ type: "text" as const, text: `${args.label} exited with code ${code}\n${tail}` }], details: { ...lease, exitCode: Number(code) } };
        }, async () => {
          const current = JSON.parse(await cli(["pane", "get", lease.pane])).result?.pane;
          if (current?.terminal_id !== lease.terminal || current.workspace_id !== workspace) throw new Error("Pane identity changed; refusing to close");
          await cli(["pane", "close", lease.pane]);
          pi.appendEntry(ENTRY, { ...lease, closed: true });
        });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  });
}
