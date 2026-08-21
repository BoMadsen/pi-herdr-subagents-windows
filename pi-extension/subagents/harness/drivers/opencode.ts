import type {
  HarnessDriver,
  SubagentLaunchContext,
  BuiltHarnessCommand,
  SubagentResultContext,
  HarnessResult,
} from "../types.ts";
import type { ResolvedRuntimePlan } from "../../runtime-routing.ts";
import { extractPaneSummary } from "../pane-summary.ts";

export class OpenCodeHarnessDriver implements HarnessDriver {
  readonly id = "opencode";
  readonly name = "OpenCode";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  formatModel(runtimePlan: Pick<ResolvedRuntimePlan, "model" | "modelId" | "provider">): string {
    return runtimePlan.model;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const {
      params,
      agentDefs,
      effectiveModel,
      effectiveCwd,
      surface,
      shell,
      inheritsConversationContext,
      roleBlock,
      modeHint,
      summaryInstruction,
    } = context;

    const fullTask = inheritsConversationContext
      ? params.task
      : `${roleBlock ?? ""}\n\n${modeHint ?? ""}\n\n${params.task}\n\n${summaryInstruction ?? ""}`;

    const cmdParts: string[] = ["opencode", "run"];

    if (effectiveModel) {
      cmdParts.push("--model", shell.quote(effectiveModel));
    }

    const sp = params.systemPrompt ?? agentDefs?.body;
    if (sp) {
      cmdParts.push("--system-prompt", shell.quote(sp));
    }

    if (params.resumeSessionId) {
      cmdParts.push("--session", shell.quote(params.resumeSessionId));
    }

    cmdParts.push(shell.quote(fullTask));

    const command = shell.withCompletionSentinel(shell.withCwd(cmdParts.join(" "), effectiveCwd));

    return {
      command,
      cli: "opencode",
      launchScriptPreamble: [
        `# OpenCode subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
        `# Surface: ${surface}`,
      ],
    };
  }

  async extractResult(context: SubagentResultContext): Promise<HarnessResult | null> {
    return { summary: extractPaneSummary(context, this.name) };
  }
}
