import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  closeHerdrSurface,
  closeOwnedSurface,
  createHerdrSurface,
  createHerdrSurfaceSplit,
  isHerdrAvailable,
  getHerdrParentPaneId,
  readHerdrScreen,
  readHerdrScreenAsync,
  inspectHerdrPane,
  renameHerdrTab,
  renameHerdrWorkspace,
  reportHerdrPaneTask,
  sendHerdrCommand,
  sendHerdrEscape,
} from "./herdr.ts";
import { createCoreBackend } from "./herdr-core.ts";
import type { PaneInspection } from "./lifecycle.ts";

export type PaneId = string;
export type SplitDirection = "right" | "down";
export type CommandShellKind = "posix" | "powershell";

export interface CommandShell {
  readonly kind: CommandShellKind;
  readonly scriptExtension: ".sh" | ".ps1";
  quote(value: string): string;
  withCwd(command: string, cwd?: string): string;
  withEnvironment(command: string, environment?: Record<string, string>): string;
  withCompletionSentinel(command: string): string;
}

export type SubagentLayout = "tab" | SplitDirection;
export type TerminalBackendKind = "herdr-tui" | "herdr-core";

export interface TerminalLaunchRequest {
  readonly name: string;
  readonly task: string;
  readonly cwd: string;
  readonly layout: SubagentLayout;
  readonly command: string;
  readonly scriptPath: string;
  readonly preamble?: string;
}

export interface TerminalBackend {
  readonly kind: TerminalBackendKind;
  readonly isAvailable: () => boolean;
  readonly launch: (request: TerminalLaunchRequest, capture?: (terminalId: string) => void) => Promise<PaneId>;
  readonly send: (paneId: PaneId, command: string) => void;
  readonly interrupt: (paneId: PaneId) => void;
  readonly read: (paneId: PaneId, lines: number) => string;
  readonly readAsync: (paneId: PaneId, lines: number) => Promise<string>;
  readonly inspect: (paneId: PaneId) => Promise<PaneInspection>;
  readonly close: (paneId: PaneId) => void;
  readonly setTask: (paneId: PaneId, task: string) => void;
  readonly renameTab: (title: string) => void;
  readonly renameWorkspace: (title: string) => void;
}

const SETUP_HINT = "Start pi inside herdr-tui (`herdr`, then `pi`) or herdr-core (`hc run pi`). PI_SUBAGENT_BACKEND=herdr-tui or herdr-core optionally overrides automatic host selection.";

export function parseSubagentLayout(raw?: string): SubagentLayout {
  const value = (raw ?? "").trim();
  if (value === "split" || value === "split:right") return "right";
  if (value === "split:down") return "down";
  return "tab";
}

export function resolveSubagentLayout(env: Record<string, string | undefined> = process.env): SubagentLayout {
  return parseSubagentLayout(env.PI_SUBAGENT_LAYOUT);
}

export function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

function createTuiSurface(name: string, layout: SubagentLayout, cwd = process.cwd(), capture?: (pane: string, terminal: string) => void): PaneId {
  if (layout !== "tab") {
    const parentPaneId = getHerdrParentPaneId();
    if (parentPaneId) return createHerdrSurfaceSplit(name, layout, parentPaneId, cwd, capture);
  }
  return createHerdrSurface(name, cwd, capture);
}

function createTuiBackend(): TerminalBackend {
  return Object.freeze({
    kind: "herdr-tui",
    isAvailable: isHerdrAvailable,
    async launch(request, capture) {
      let terminalId = "";
      const paneId = createTuiSurface(request.name, request.layout, request.cwd, (_pane, id) => { terminalId = id; });
      try {
        reportHerdrPaneTask(paneId, request.task);
        await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
        sendHerdrCommand(paneId, commandShell.withEnvironment(scriptLauncher(request.scriptPath), { PI_SUBAGENT_SURFACE: paneId }));
        capture?.(terminalId);
        return paneId;
      } catch (error) {
        try { closeOwnedSurface(paneId, terminalId); } catch (cleanup) {
          throw new AggregateError([error, cleanup], `Launch failed: ${error}; could not close pane ${paneId}: ${cleanup}`);
        }
        throw error;
      }
    },
    send: sendHerdrCommand,
    interrupt: sendHerdrEscape,
    read: readHerdrScreen,
    readAsync: readHerdrScreenAsync,
    async inspect(paneId) {
      const result = await inspectHerdrPane(paneId);
      return result.kind === "present" ? { ...result, observedAt: Date.now() } : result;
    },
    close: closeHerdrSurface,
    setTask: reportHerdrPaneTask,
    renameTab: renameHerdrTab,
    renameWorkspace: renameHerdrWorkspace,
  } satisfies TerminalBackend);
}

function detectOwningBackend(): TerminalBackendKind | undefined {
  const probe = (bin: string, args: string[], timeout = 1000) => execFileSync(bin, args, {
    encoding: "utf8", timeout, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const candidates = new Map<number, TerminalBackendKind>();
  for (const bin of ["hc", "herdr-core"]) {
    try {
      const record = JSON.parse(probe(bin, ["get", process.env.HC_TERMINAL_ID!, "--json"]));
      if (record.address === process.env.HC_TERMINAL_ID && record.state === "live" && Number.isSafeInteger(record.pid) && record.pid > 0) {
        candidates.set(record.pid, "herdr-core");
      }
      break;
    } catch {}
  }
  if (process.env.HERDR_PANE_ID) {
    try {
      const record = JSON.parse(probe("herdr", ["pane", "process-info", "--pane", process.env.HERDR_PANE_ID]));
      const pid = record?.result?.process_info?.shell_pid;
      if (Number.isSafeInteger(pid) && pid > 0 && !candidates.has(pid)) candidates.set(pid, "herdr-tui");
    } catch {}
  }
  if (!candidates.size) return undefined;
  try {
    const processes = process.platform === "win32"
      ? probe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1}" -f $_.ProcessId, $_.ParentProcessId }'], 5000)
      : probe("ps", ["-axo", "pid=,ppid="]);
    const parents = new Map(processes.trim().split("\n").map((line) => {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      return [pid, ppid] as const;
    }));
    const visited = new Set<number>();
    for (let pid = process.pid; pid > 0 && !visited.has(pid); pid = parents.get(pid) ?? 0) {
      const kind = candidates.get(pid);
      if (kind) return kind;
      visited.add(pid);
    }
  } catch {}
  return undefined;
}

let selectedBackend: TerminalBackend | undefined;
let selectionError: Error | undefined;

export function getTerminalBackend(): TerminalBackend {
  if (selectionError) throw selectionError;
  if (selectedBackend) return selectedBackend;
  const override = process.env.PI_SUBAGENT_BACKEND;
  const core = Boolean(process.env.HC_TERMINAL_ID);
  const tui = process.env.HERDR_ENV === "1";
  if (override !== undefined && override !== "herdr-tui" && override !== "herdr-core") {
    selectionError = new Error(`Cannot select terminal backend. ${SETUP_HINT}`);
    throw selectionError;
  }
  const kind = override ?? (core && tui ? detectOwningBackend() : undefined) ?? (core ? "herdr-core" : "herdr-tui");
  selectedBackend = kind === "herdr-core" ? createCoreBackend() : createTuiBackend();
  return selectedBackend;
}

export function isTerminalAvailable(): boolean {
  try {
    return getTerminalBackend().isAvailable();
  } catch {
    return false;
  }
}

export function terminalSetupHint(): string {
  return selectionError?.message ?? SETUP_HINT;
}

function assertTerminalAvailable(): TerminalBackend {
  const backend = getTerminalBackend();
  if (!backend.isAvailable()) throw new Error(`${backend.kind} is not available. ${SETUP_HINT}`);
  return backend;
}

function quotePosix(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function quotePowerShell(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

export function createCommandShell(kind: CommandShellKind = process.platform === "win32" ? "powershell" : "posix"): CommandShell {
  if (kind === "powershell") {
    return {
      kind,
      scriptExtension: ".ps1",
      quote: quotePowerShell,
      withCwd(command, cwd) {
        return cwd ? `Set-Location -LiteralPath ${quotePowerShell(cwd)} -ErrorAction Stop; ${command}` : command;
      },
      withEnvironment(command, environment) {
        const assignments = Object.entries(environment ?? {})
          .map(([key, value]) => `$env:${key} = ${quotePowerShell(value)}`);
        return assignments.length > 0 ? `${assignments.join("; ")}; ${command}` : command;
      },
      withCompletionSentinel(command) {
        return `try { $ErrorActionPreference = 'Stop'; ${command}; $subagentExitCode = [int]$LASTEXITCODE } catch { [Console]::Error.WriteLine($_); $subagentExitCode = 1 }; Write-Output ("__SUBAGENT_DONE_{0}__" -f $subagentExitCode); exit $subagentExitCode`;
      },
    };
  }

  return {
    kind,
    scriptExtension: ".sh",
    quote: quotePosix,
    withCwd(command, cwd) {
      return cwd ? `cd ${quotePosix(cwd)} && ${command}` : command;
    },
    withEnvironment(command, environment) {
      const assignments = Object.entries(environment ?? {})
        .map(([key, value]) => `${key}=${quotePosix(value)}`);
      return assignments.length > 0 ? `${assignments.join(" ")} ${command}` : command;
    },
    withCompletionSentinel(command) {
      return `${command}; echo '__SUBAGENT_DONE_'$?'__'`;
    },
  };
}

const commandShell = createCommandShell();

/** Quote text for the shell used by subagent panes on this platform. */
export function shellQuote(value: string): string {
  return commandShell.quote(value);
}

export function getCommandShell(): CommandShell {
  return commandShell;
}

function writeScript(scriptPath: string, command: string, preamble?: string): void {
  mkdirSync(dirname(scriptPath), { recursive: true });
  const body = [preamble?.trimEnd(), command, ""].filter(line => line !== undefined).join("\n");
  writeFileSync(scriptPath, (commandShell.kind === "powershell" ? "\uFEFF" : "#!/bin/bash\n") + body, { mode: 0o755 });
}

function scriptLauncher(scriptPath: string): string {
  const interpreter = commandShell.kind === "powershell" ? "powershell.exe -NoProfile -ExecutionPolicy Bypass -File" : "bash";
  return `${interpreter} ${shellQuote(scriptPath)}`;
}

export async function launchOwnedSubagentTerminal(request: TerminalLaunchRequest): Promise<{ surface: PaneId; terminalId: string }> {
  const backend = assertTerminalAvailable();
  const windows = commandShell.kind === "powershell";
  const bindings = [windows ? `$env:PI_SUBAGENT_BACKEND = ${shellQuote(backend.kind)}` : `export PI_SUBAGENT_BACKEND=${shellQuote(backend.kind)}`];
  if (backend.kind === "herdr-core") bindings.push(windows ? "$env:PI_SUBAGENT_SURFACE = $env:HC_TERMINAL_ID" : 'export PI_SUBAGENT_SURFACE="$HC_TERMINAL_ID"');
  writeScript(request.scriptPath, request.command, [...bindings, request.preamble].filter(Boolean).join("\n"));
  let terminalId = "";
  const surface = await backend.launch(request, id => { terminalId = id; });
  return { surface, terminalId: backend.kind === "herdr-core" ? coreIdentity(surface) : terminalId };
}

export async function launchSubagentTerminal(request: TerminalLaunchRequest): Promise<PaneId> {
  return (await launchOwnedSubagentTerminal(request)).surface;
}

function coreIdentity(surface: PaneId): string {
  return JSON.stringify(["herdr-core", process.env.HC_SOCKET ?? null, process.env.HC_SESSION ?? null, surface]);
}

export function closeOwnedTerminal(surface: PaneId, terminalId: string): void {
  const backend = assertTerminalAvailable();
  if (backend.kind === "herdr-tui") return closeOwnedSurface(surface, terminalId);
  if (terminalId !== coreIdentity(surface)) throw new Error(`Refusing to close ${surface}: terminal identity changed`);
  backend.close(surface);
}

export function createSubagentSurface(name: string, layout: SubagentLayout = "tab", capture?: (pane: string, terminal: string) => void): PaneId {
  if (assertTerminalAvailable().kind !== "herdr-tui") throw new Error("Use launchSubagentTerminal for herdr-core");
  return createTuiSurface(name, layout, process.cwd(), capture);
}

export function createSubagentPane(name: string): PaneId {
  return createSubagentSurface(name);
}

export function renameCurrentTab(title: string): void {
  assertTerminalAvailable().renameTab(title);
}

export function renameCurrentWorkspace(title: string): void {
  assertTerminalAvailable().renameWorkspace(title);
}

export function runInPane(paneId: PaneId, command: string): void {
  assertTerminalAvailable().send(paneId, command);
}

export function interruptPane(paneId: PaneId): void {
  assertTerminalAvailable().interrupt(paneId);
}

export function runScriptInPane(
  paneId: PaneId,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-herdr-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${commandShell.scriptExtension}`,
    );
  writeScript(scriptPath, command, options?.scriptPreamble);
  runInPane(paneId, scriptLauncher(scriptPath));
  return scriptPath;
}

export function readPane(paneId: PaneId, lines = 50): string {
  return assertTerminalAvailable().read(paneId, lines);
}

export async function readPaneAsync(paneId: PaneId, lines = 50): Promise<string> {
  return assertTerminalAvailable().readAsync(paneId, lines);
}

export type { PaneInspection, HerdrAgentStatus } from "./lifecycle.ts";

export async function inspectPane(paneId: PaneId): Promise<PaneInspection> {
  return assertTerminalAvailable().inspect(paneId);
}

export function closePane(paneId: PaneId): void {
  assertTerminalAvailable().close(paneId);
}

export function setPaneTask(paneId: PaneId, task: string): void {
  if (isTerminalAvailable()) getTerminalBackend().setTask(paneId, task);
}
