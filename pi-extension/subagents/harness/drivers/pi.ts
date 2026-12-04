import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  HarnessDriver,
  SubagentLaunchContext,
  BuiltHarnessCommand,
} from "../types.ts";
import { getSubagentActivityFile } from "../../activity.ts";
import type { ResolvedRuntimePlan } from "../../runtime-routing.ts";

const SUBAGENT_CONTROL_TOOLS = ["caller_ping", "subagent_done"] as const;

export function buildSubagentToolAllowlist(effectiveTools?: string): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  if (requested.length === 0) return null;

  const allow = new Set(requested);
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

export function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

export function buildPiSessionArgs(
  sessionPath: string,
  subagentsDir: string,
  toolAllowlist: string | null,
  shellQuote: (s: string) => string,
): string[] {
  const parts = ["pi", "--session", shellQuote(sessionPath), "-e", shellQuote(join(subagentsDir, "subagent-done.ts"))];
  if (toolAllowlist !== null) parts.push("--tools", shellQuote(toolAllowlist));
  return parts;
}

export class PiHarnessDriver implements HarnessDriver {
  readonly id = "pi";
  readonly name = "Pi";
  readonly hasActivitySnapshots = true;
  readonly supportsTurnInterrupt = true;

  formatModel(runtimePlan: Pick<ResolvedRuntimePlan, "model" | "modelId" | "provider">): string {
    return runtimePlan.model;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const {
      params,
      agentDefs,
      runtimePlan,
      effectiveModel,
      effectiveThinking,
      artifactDir,
      subagentSessionFile,
      effectiveCwd,
      localAgentDir,
      effectiveAutoExit,
      taskDelivery,
      denySet,
      identity,
      identityInSystemPrompt,
      systemPromptMode,
      roleBlock,
      modeHint,
      summaryInstruction,
      subagentsDir,
      shell,
    } = context;

    const toolAllowlist = buildSubagentToolAllowlist(params.tools ?? agentDefs?.tools);
    const parts = buildPiSessionArgs(subagentSessionFile, subagentsDir, toolAllowlist, shell.quote);
    parts.push("--name", shell.quote(params.name.trim() || "subagent"));

    if (effectiveModel) {
      parts.push("--model", shell.quote(effectiveModel));
    }
    if (effectiveThinking) {
      parts.push("--thinking", shell.quote(effectiveThinking));
    }

    if (identityInSystemPrompt && identity) {
      const flag = systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
      const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const spSafeName = params.name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      const syspromptPath = join(artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`);
      mkdirSync(dirname(syspromptPath), { recursive: true });
      writeFileSync(syspromptPath, identity, "utf8");
      parts.push(flag, shell.quote(syspromptPath));
    }

    const denyTools = [...(denySet ?? [])];
    const environment: Record<string, string> = {};
    if (localAgentDir && existsSync(localAgentDir)) {
      environment.PI_CODING_AGENT_DIR = localAgentDir;
    } else if (process.env.PI_CODING_AGENT_DIR) {
      environment.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
    }

    environment.PI_DENY_TOOLS = denyTools.join(",");
    environment.PI_SUBAGENT_NAME = params.name;
    if (params.agent) {
      environment.PI_SUBAGENT_AGENT = params.agent;
    }
    // Always set both states so a persistent launch cannot inherit auto-exit.
    environment.PI_SUBAGENT_AUTO_EXIT = effectiveAutoExit ? "1" : "0";
    environment.PI_SUBAGENT_SESSION = subagentSessionFile;
    environment.PI_SUBAGENT_ID = params.id;
    const activityFile = getSubagentActivityFile(artifactDir, params.id);
    environment.PI_SUBAGENT_ACTIVITY_FILE = activityFile;
    environment.PI_SUBAGENT_EXIT_FILE = `${activityFile}.exit`;

    const fullTask = taskDelivery === "direct"
      ? params.task
      : `${roleBlock ?? ""}\n\n${modeHint ?? ""}\n\n${params.task}\n\n${summaryInstruction ?? ""}`;

    let taskArg: string;
    if (taskDelivery === "direct") {
      taskArg = fullTask;
    } else {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const safeName = params.name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      const artifactName = `context/${safeName || "subagent"}-${timestamp}.md`;
      const artifactPath = join(artifactDir, artifactName);
      mkdirSync(dirname(artifactPath), { recursive: true });
      writeFileSync(artifactPath, fullTask, "utf8");
      taskArg = `@${artifactPath}`;
    }

    const effectiveSkills = params.skills ?? agentDefs?.skills;
    const promptArgs = buildPiPromptArgs({
      effectiveSkills,
      taskDelivery,
      taskArg,
    });
    for (const promptArg of promptArgs) {
      parts.push(shell.quote(promptArg));
    }

    const command = shell.withCompletionSentinel(
      shell.withCwd(shell.withEnvironment(parts.join(" "), environment), effectiveCwd),
    );

    return {
      command,
      piToolPolicy: { denyTools, toolAllowlist },
      sessionFile: subagentSessionFile,
      cli: "pi",
      launchScriptPreamble: [
        `# Subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
        `# Session: ${subagentSessionFile}`,
        `# Runtime: ${runtimePlan.model} (thinking: ${runtimePlan.thinking})`,
      ],
    };
  }
}
