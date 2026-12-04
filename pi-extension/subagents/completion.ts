import { existsSync, readFileSync, rmSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { readSubagentActivityFile } from "./activity.ts";

interface PiChildWatch {
  id: string;
  surface: string;
  activityFile: string;
  cwd?: string;
  launchScriptFile?: string;
  startupTimeoutMs?: number;
  stallWarningMs?: number;
  onStall?: (message: string) => void;
}

const ABORT_MESSAGE = "Aborted while waiting for subagent to finish";
const PANE_DISAPPEARED = "Subagent pane disappeared before completion evidence was recorded.";
const PROGRAM_ENDED = "Subagent program ended before completion evidence was recorded.";
const TERMINAL_SENTINEL = /__SUBAGENT_DONE_(\d+)__/;

export interface CompletionResult {
  reason: "done" | "ping" | "sentinel" | "error";
  exitCode: number;
  keepOpen?: boolean;
  ping?: { name: string; message: string };
  errorMessage?: string;
}

export interface CompletionOptions {
  intervalMs: number;
  piChild?: PiChildWatch;
  readTerminalTail: () => Promise<string>;
  inspectPane?: () => Promise<import("./lifecycle.ts").PaneInspection>;
  /** Bounded artifact grace after explicit pane disappearance. Default: 500ms. */
  paneDisappearanceGraceMs?: number;
  onPaneInspection?: (
    inspection: import("./lifecycle.ts").PaneInspection,
    observedAt: number,
  ) => void;
  sessionFile?: string;
  sentinelFile?: string;
  /** Per-job replayable record; unlike legacy session.exit, never consumed on read. */
  exitFile?: string;
  onTick?: (elapsedSeconds: number) => void;
}

export function interpretExitSidecar(data: unknown): CompletionResult {
  const payload = data as {
    type?: unknown;
    keepOpen?: unknown;
    name?: unknown;
    message?: unknown;
    errorMessage?: unknown;
  };

  if (payload?.type === "ping") {
    return {
      reason: "ping",
      exitCode: 0,
      ping: {
        name: typeof payload.name === "string" ? payload.name : "subagent",
        message: typeof payload.message === "string" ? payload.message : "",
      },
    };
  }

  if (payload?.type === "error") {
    const errorMessage =
      typeof payload.errorMessage === "string" && payload.errorMessage.trim()
        ? payload.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return {
      reason: "error", exitCode: 1, errorMessage,
      ...(typeof payload.keepOpen === "boolean" ? { keepOpen: payload.keepOpen } : {}),
    };
  }

  if (payload?.type === "done") {
    return {
      reason: "done",
      exitCode: 0,
      ...(typeof payload.keepOpen === "boolean" ? { keepOpen: payload.keepOpen } : {}),
    };
  }

  return {
    reason: "error",
    exitCode: 1,
    errorMessage: "Invalid subagent completion sidecar: unsupported payload type.",
  };
}

function consumeExitSidecar({sessionFile, exitFile: perJob}: CompletionOptions): CompletionResult | null {
  if (!sessionFile && !perJob) return null;

  const exitFile = perJob ?? `${sessionFile}.exit`;
  if (!existsSync(exitFile)) return null;

  try {
    const result = interpretExitSidecar(JSON.parse(readFileSync(exitFile, "utf8")));
    if (!perJob) rmSync(exitFile, { force: true });
    return result;
  } catch {
    // The child may still be writing the file. Retry on the next polling cycle.
    return null;
  }
}

function terminalExitCode(screen: string): number | null {
  const match = screen.match(TERMINAL_SENTINEL);
  return match ? Number.parseInt(match[1], 10) : null;
}

function completionArtifact(options: CompletionOptions): CompletionResult | null {
  const sidecar = consumeExitSidecar(options);
  if (sidecar) return sidecar;
  if (options.sentinelFile && existsSync(options.sentinelFile)) {
    return { reason: "sentinel", exitCode: 0 };
  }
  return null;
}

async function waitForDisappearanceArtifacts(
  signal: AbortSignal,
  options: CompletionOptions,
): Promise<CompletionResult | null> {
  const immediate = completionArtifact(options);
  if (immediate) return immediate;

  const graceMs = Math.max(0, options.paneDisappearanceGraceMs ?? 500);
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await abortableDelay(Math.min(25, remaining), signal);
    const result = completionArtifact(options);
    if (result) return result;
    try {
      const exitCode = terminalExitCode(await options.readTerminalTail());
      if (exitCode !== null) return { reason: "sentinel", exitCode };
    } catch {}
  }
  return null;
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error(ABORT_MESSAGE));

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(ABORT_MESSAGE));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForEvidence(
  signal: AbortSignal,
  options: CompletionOptions,
): Promise<CompletionResult> {
  const startedAt = Date.now();

  for (;;) {
    if (signal.aborted) throw new Error(ABORT_MESSAGE);

    const artifact = completionArtifact(options);
    if (artifact) return artifact;

    try {
      const exitCode = terminalExitCode(await options.readTerminalTail());
      if (!signal.aborted && exitCode !== null) return { reason: "sentinel", exitCode };
    } catch {
      // Terminal reads are only sentinel/output probes; Herdr status is polled
      // independently below, even when terminal reads succeed.
    }

    if (signal.aborted) throw new Error(ABORT_MESSAGE);
    if (options.inspectPane) {
      let inspection: import("./lifecycle.ts").PaneInspection;
      try {
        inspection = await options.inspectPane();
      } catch (error) {
        inspection = { kind: "unavailable", error: String(error) };
      }
      if (signal.aborted) throw new Error(ABORT_MESSAGE);
      const observedAt = Date.now();
      options.onPaneInspection?.(inspection, observedAt);
      if (inspection.kind === "missing" || (inspection.kind === "present" && inspection.ended)) {
        const racedCompletion = await waitForDisappearanceArtifacts(signal, options);
        if (racedCompletion) return racedCompletion;
        return {
          reason: "error",
          exitCode: 1,
          errorMessage: inspection.kind === "missing" ? PANE_DISAPPEARED : PROGRAM_ENDED,
        };
      }
    }

    options.onTick?.(Math.floor((Date.now() - startedAt) / 1000));
    await abortableDelay(options.intervalMs, signal);
  }
}

function timeoutMs(override: number | undefined, env: string | undefined, fallback: number): number {
  const value = override ?? Number(env);
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

function diagnosticText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\p{Cc}]+/gu, " ").trim().slice(-800);
}

export async function waitForCompletion(signal: AbortSignal, options: CompletionOptions): Promise<CompletionResult> {
  const child = options.piChild;
  if (!child) return waitForEvidence(signal, options);

  const startupMs = timeoutMs(child.startupTimeoutMs, process.env.PI_SUBAGENT_STARTUP_TIMEOUT_MS, 60_000);
  const stallMs = timeoutMs(child.stallWarningMs, process.env.PI_SUBAGENT_STALL_WARNING_MS, 300_000);
  const deadline = Date.now() + startupMs;
  let lastProgress = Date.now();
  let lastSequence: number | undefined;
  let lastEvent = "none";
  let warned = false;
  let tail = "";
  let probeError = "";
  const stop = new AbortController();
  const watchSignal = AbortSignal.any([signal, stop.signal]);

  const diagnostics = (reason: string, exitCode = 1): CompletionResult => ({
    reason: "error", exitCode,
    errorMessage: [reason, `Job: ${child.id}; pane: ${child.surface}; cwd: ${child.cwd ?? "not recorded"}`,
      `Activity: ${child.activityFile}`, child.launchScriptFile && `Launcher: ${child.launchScriptFile}`,
      probeError && `Last probe error: ${probeError}`, tail && `Last terminal output: ${tail}`,
    ].filter(Boolean).join("\n"),
  });

  // Disk supervision is independent of Herdr IPC. A wedged read/inspection must
  // not prevent the startup deadline, cancellation, or a later completion sidecar.
  const supervise = async (): Promise<CompletionResult> => {
    for (;;) {
      if (watchSignal.aborted) throw new Error(ABORT_MESSAGE);
      const artifact = completionArtifact(options);
      if (artifact) return artifact;
      const read = readSubagentActivityFile(child.activityFile, child.id);
      const now = Date.now();
      if (read.ok && (lastSequence !== read.activity.sequence || lastEvent !== read.activity.latestEvent)) {
        lastSequence = read.activity.sequence;
        lastEvent = read.activity.latestEvent;
        lastProgress = now;
        warned = false;
      }
      if (lastSequence === undefined && now >= deadline) {
        return diagnostics(`Pi child did not acknowledge startup within ${startupMs}ms (activity ${read.ok ? "unseen" : read.reason}).`);
      }
      if (lastSequence !== undefined && !warned && now - lastProgress >= stallMs) {
        warned = true;
        try {
          child.onStall?.(`Pi job ${child.id} (pane ${child.surface}) has reported no progress for ${Math.floor((now - lastProgress) / 1000)}s; last event: ${lastEvent}. Still monitoring; the child has not been stopped.`);
        } catch { /* Notification failure must never terminate a running child. */ }
      }
      await abortableDelay(Math.min(options.intervalMs, lastSequence === undefined ? deadline - now : stallMs), watchSignal);
    }
  };

  try {
    const result = await Promise.race([waitForEvidence(watchSignal, {
      ...options,
      async readTerminalTail() {
        try {
          const screen = await options.readTerminalTail();
          if (screen.trim()) tail = diagnosticText(screen);
          return screen;
        } catch (error) {
          probeError = diagnosticText(String(error));
          throw error;
        }
      },
      onPaneInspection(inspection, now) {
        if (inspection.kind !== "present" && inspection.error) probeError = diagnosticText(inspection.error);
        options.onPaneInspection?.(inspection, now);
      },
    }), supervise()]);
    if (result.reason === "sentinel" && lastSequence === undefined && !readSubagentActivityFile(child.activityFile, child.id).ok) {
      return diagnostics(`Pi exited with code ${result.exitCode} before acknowledging startup.`, result.exitCode || 1);
    }
    if (result.reason === "error" && (result.errorMessage === PANE_DISAPPEARED || result.errorMessage === PROGRAM_ENDED)) {
      return diagnostics(result.errorMessage);
    }
    return result;
  } finally {
    stop.abort();
  }
}
