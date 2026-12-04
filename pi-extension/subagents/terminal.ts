import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  closeHerdrSurface,
  createHerdrSurface,
  createHerdrSurfaceSplit,
  isHerdrAvailable,
  readHerdrScreen,
  readHerdrScreenAsync,
  inspectHerdrPane,
  renameHerdrTab,
  renameHerdrWorkspace,
  reportHerdrPaneTask,
  sendHerdrCommand,
  sendHerdrEscape,
} from "./herdr.ts";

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

const SETUP_HINT = "Start pi inside herdr (`herdr`, then run `pi`).";

export function isTerminalAvailable(): boolean {
  return isHerdrAvailable();
}

export function terminalSetupHint(): string {
  return SETUP_HINT;
}

function assertTerminalAvailable(): void {
  if (!isTerminalAvailable()) throw new Error(`herdr is not available. ${SETUP_HINT}`);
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

/** Create a new herdr tab and return its root pane ID. */
export function createSubagentPane(name: string): PaneId {
  assertTerminalAvailable();
  return createHerdrSurface(name);
}

/** Split the current herdr pane and return the child pane ID. */
export function splitCurrentPane(name: string, direction: SplitDirection): PaneId {
  assertTerminalAvailable();
  return createHerdrSurfaceSplit(name, direction);
}

export function renameCurrentTab(title: string): void {
  assertTerminalAvailable();
  renameHerdrTab(title);
}

export function renameCurrentWorkspace(title: string): void {
  assertTerminalAvailable();
  renameHerdrWorkspace(title);
}

export function runInPane(paneId: PaneId, command: string): void {
  assertTerminalAvailable();
  sendHerdrCommand(paneId, command);
}

export function interruptPane(paneId: PaneId): void {
  assertTerminalAvailable();
  sendHerdrEscape(paneId);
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
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptLines = commandShell.kind === "posix" ? ["#!/bin/bash"] : [];
  if (options?.scriptPreamble) scriptLines.push(options.scriptPreamble.trimEnd());
  scriptLines.push(command);
  writeFileSync(scriptPath, `${scriptLines.join("\n")}\n`, { mode: 0o755 });

  const launcher = commandShell.kind === "powershell"
    ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${commandShell.quote(scriptPath)}`
    : `bash ${commandShell.quote(scriptPath)}`;
  runInPane(paneId, launcher);
  return scriptPath;
}

export function readPane(paneId: PaneId, lines = 50): string {
  assertTerminalAvailable();
  return readHerdrScreen(paneId, lines);
}

export async function readPaneAsync(paneId: PaneId, lines = 50): Promise<string> {
  assertTerminalAvailable();
  return readHerdrScreenAsync(paneId, lines);
}

export type { PaneInspection, HerdrAgentStatus } from "./lifecycle.ts";

export async function inspectPane(paneId: PaneId): Promise<import("./lifecycle.ts").PaneInspection> {
  assertTerminalAvailable();
  const result = await inspectHerdrPane(paneId);
  if (result.kind === "present") {
    return { kind: "present", observedAt: Date.now(), ...result };
  }
  return result;
}

export function closePane(paneId: PaneId): void {
  assertTerminalAvailable();
  closeHerdrSurface(paneId);
}

export function setPaneTask(paneId: PaneId, task: string): void {
  if (!isTerminalAvailable()) return;
  reportHerdrPaneTask(paneId, task);
}
