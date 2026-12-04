import { statSync } from "node:fs";
import { resolve } from "node:path";
import { closeOwnedTerminal, createSubagentSurface, setPaneTask } from "./terminal.ts";

export function resolveLaunchCwd(base: string, cwd?: string): string {
  const directory = resolve(base, cwd ?? ".");
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Subagent cwd is not an existing directory: ${directory}`);
  }
  return directory;
}

/** The caller takes ownership only after the pane accepts the launch script. */
export async function launchInNewPane<T>(
  name: string,
  task: string | undefined,
  delayMs: number,
  launch: (surface: string) => T,
  providedPanes?: { create(name: string): string; close(surface: string): void; setTask(surface: string, task: string): void },
): Promise<{ surface: string; result: T }> {
  let terminalId = "";
  const panes = providedPanes ?? {
    create: (label: string) => createSubagentSurface(label, "tab", (_pane, id) => { terminalId = id; }),
    close: (surface: string) => closeOwnedTerminal(surface, terminalId),
    setTask: setPaneTask,
  };
  const surface = panes.create(name);
  try {
    if (task) panes.setTask(surface, task);
    await new Promise<void>((ready) => setTimeout(ready, delayMs));
    const result = await launch(surface);
    return { surface, result };
  } catch (error) {
    try {
      panes.close(surface);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Launch failed: ${error}; could not close pane ${surface}: ${cleanupError}`);
    }
    throw error;
  }
}
