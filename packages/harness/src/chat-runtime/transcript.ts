import { createHash } from "node:crypto";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  Tool,
} from "@earendil-works/pi-ai";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";
import {
  ContentBlock,
  JsonSchema,
  TurnLimit,
  type ToolCall,
  type ToolDefinition,
  type SessionPolicy,
  type RuntimeEvent,
  type CallUsage,
} from "@neuve/runtime";
import { skillRoots } from "@neuve/runtime/skills";
import type { Effect } from "effect";
import { CodingTools } from "@earendil-works/pi-durable/tools";

/** The pass-through that records a runtime's own work in pi's transcript (extension.ts). */
export const RUNTIME_WORK_TOOL = "runtime_work";
/** pi's shell and file tools, which a runtime with its own tools has already: never served to it. */
const CODING_TOOLS = new Set(CodingTools.tools?.map((tool) => tool.name) ?? []);
export const PLAN_TOOL = "plan_write";
export const PLAN_ENTER_TOOL = "plan_enter";
export const QUESTION_TOOLS: ReadonlySet<string> = new Set([
  "question",
  PLAN_ENTER_TOOL,
]);
const PLAN_COMMENT_TOOL = "plan_comment_answer";
export const ATTENDED_SECTION = "neuve.chat.request-attended";
const planningRequest = Symbol.for("neuve.chat.plan-request");
/**
 * Neuve runs these tools outside the runtime sandbox. Questions and comment answers stay in the
 * chat, live_canvas writes only the channel's own document, and plans use a host-chosen file.
 * The host chooses build agent worktrees in owner-only channels and limits agent messages to
 * one build's agents, sent by those agents or by the chat that drafted the build's plan.
 */
const SANDBOX_TOOLS: ReadonlySet<string> = new Set([
  ...QUESTION_TOOLS,
  PLAN_TOOL,
  PLAN_COMMENT_TOOL,
  "live_canvas",
  "agent_start",
  "agent_land",
  "agent_message",
  // The channel verifies the owner's latest message before it changes another agent's settings.
  "set_agent_model",
  "manage_storage",
  // The host chooses the repository, revision, branch and plan and bounds every scope path.
  "neuve_query",
]);

export type Log = (
  event: string,
  fields: Readonly<Record<string, unknown>>,
) => void;
export type Pointer = {
  session: string;
  resumePoint?: string;
  completed?: true;
};
export function pointer(message: Message): Pointer | undefined {
  if (message.role !== "assistant") return;
  const match = /^native:([^:]+):(.*?)(:c)?$/.exec(message.responseId ?? "");
  if (!match?.[1]) return;
  return {
    session: match[1],
    ...(match[2] ? { resumePoint: match[2] } : {}),
    ...(match[2] && match[3] ? { completed: true } : {}),
  };
}
export function responseId(
  session: string,
  resumePoint = "",
  completed = false,
): string {
  return `native:${session}:${resumePoint}${resumePoint && completed ? ":c" : ""}`;
}
export function full(message: Message): boolean {
  return (
    message.role === "assistant" &&
    (message.stopReason === "stop" || message.stopReason === "toolUse") &&
    pointer(message)?.resumePoint !== undefined
  );
}
export function newest(messages: readonly Message[]) {
  const index = messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  const message = messages[index];
  return { index, message, pointer: message ? pointer(message) : undefined };
}
export function userContent(messages: readonly Message[]): ContentBlock[] {
  return messages.flatMap((message) => {
    if (message.role !== "user") return [];
    if (typeof message.content === "string")
      return [{ type: "text", text: message.content }];
    return message.content.map((block) => ContentBlock.parse(block));
  });
}
export function resultText(result: ToolResultMessage): string {
  return result.content
    .map((block) =>
      block.type === "text"
        ? block.text
        : "An image was returned and shown in the chat.",
    )
    .join("\n");
}
export function alreadyRan(
  results: readonly ToolResultMessage[],
): ContentBlock[] {
  return results.map((result) => ({
    type: "text",
    text: result.isError
      ? `The ${result.toolName} call returned an error: ${resultText(result)}`
      : `${result.toolName} already ran. Do not call it again. Result:\n${resultText(result)}`,
  }));
}
// Hash model-visible fields only, so copies and pi's JSON publication preserve the digest.
export function digest(messages: readonly Message[]): string {
  const visible = messages.map((message) => {
    switch (message.role) {
      case "assistant":
        return {
          role: message.role,
          content: message.content,
          provider: message.provider,
          model: message.model,
          responseId: message.responseId,
          stopReason: message.stopReason,
        };
      case "toolResult":
        return {
          role: message.role,
          content: message.content,
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          isError: message.isError,
        };
      case "system":
        return {
          role: message.role,
          content: message.content,
          sections: message.sections,
          toolsAdded: message.toolsAdded,
          toolsRemoved: message.toolsRemoved,
        };
      case "user":
        return { role: message.role, content: message.content };
    }
  });
  return createHash("sha256").update(JSON.stringify(visible)).digest("hex");
}
// pi omits failed partials from later requests. They cannot be part of an acknowledged head.
export function headDigest(messages: readonly Message[]): string {
  return digest(
    messages.filter(
      (message) =>
        message.role !== "assistant" ||
        (message.stopReason !== "error" && message.stopReason !== "aborted"),
    ),
  );
}
export function definitions(
  tools: readonly Tool[],
  handle: (
    name: string,
    call: ToolCall | undefined,
    input: unknown,
  ) => Effect.Effect<import("@neuve/runtime").ToolOutcome>,
  deferredTools?: ReadonlyMap<string, string | undefined>,
): ToolDefinition[] {
  return tools.map((tool) => {
    const codexApp = deferredTools?.get(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: JsonSchema.parse(tool.parameters),
      strict: false,
      ...(deferredTools?.has(tool.name) ? { deferred: true } : {}),
      ...(codexApp === undefined ? {} : { codexApp }),
      hints: {
        readOnly: false,
        destructive: false,
        idempotent: false,
        openWorld: false,
      },
      handle: (input, call) => handle(tool.name, call, input),
    };
  });
}
export function policy(
  messages: readonly Message[],
  handle: Parameters<typeof definitions>[1],
  model?: SessionPolicy["model"],
  where: {
    folder?: string | undefined;
    skills?: { home: string; carried?: string | undefined } | undefined;
    ownTools?: boolean;
    pluginTools?: ReadonlySet<string> | undefined;
    mcpServers?: SessionPolicy["mcpServers"];
    deferredTools?: ReadonlyMap<string, string | undefined> | undefined;
    approvals?: boolean;
    attended?: boolean;
    commands?: SessionPolicy["commands"];
  } = {},
): SessionPolicy {
  const sandboxed = where.ownTools === true;
  const planning = messages.some(
    (message) =>
      message.role === "system" &&
      Reflect.get(message, planningRequest) === true,
  );
  const approvalPolicy =
    sandboxed && where.approvals && where.attended && !planning
      ? "ask"
      : "allow";
  // The pass-through is served to no runtime; a runtime with its own shell and file editor
  // uses those, not a second set that would run outside its sandbox.
  const offered = getCurrentTools(messages).filter(
    (tool) =>
      tool.name !== RUNTIME_WORK_TOOL &&
      !(sandboxed && CODING_TOOLS.has(tool.name)),
  );
  // Serving a tool is running it: the bridge hands pi every call to a served tool, outside the
  // runtime's sandbox. Offer only tools that preserve that sandbox's limits.
  const withheld = sandboxed
    ? offered.filter(
        (tool) =>
          !SANDBOX_TOOLS.has(tool.name) &&
          (planning || !where.pluginTools?.has(tool.name)),
      )
    : [];
  const served = offered.filter((tool) => !withheld.includes(tool));
  const prompt = [getCurrentSystemPrompt(messages)];
  if (withheld.length) {
    const unavailable = `These tools would run outside your sandbox, so Neuve withholds them: ${withheld.map((tool) => tool.name).join(", ")}.`;
    prompt.push(
      planning
        ? unavailable
        : `${unavailable} Where these instructions ask you to use one of them first, such as starting a lane before changing files, use your own tools instead. Keep this chat's work in its working folder. If the work needs a withheld tool, say so in your reply.`,
    );
  }
  if (sandboxed && planning && served.some((tool) => tool.name === PLAN_TOOL)) {
    prompt.push(
      `Save the plan with Neuve's MCP tool \`${PLAN_TOOL}\`. It works in a read-only workspace.`,
    );
  }
  const mcpServers =
    where.folder !== undefined && !planning && !where.attended
      ? where.mcpServers
      : undefined;
  return {
    systemPrompt: prompt.filter(Boolean).join("\n\n"),
    tools: definitions(served, handle, where.deferredTools),
    approvalPolicy,
    ...(sandboxed && !planning && where.commands
      ? { commands: where.commands }
      : {}),
    turnLimit: TurnLimit.parse(Number.MAX_SAFE_INTEGER),
    ...(model ? { model } : {}),
    ...(where.folder !== undefined && (sandboxed || mcpServers !== undefined)
      ? { folder: where.folder }
      : {}),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(where.skills !== undefined && where.folder !== undefined
      ? { skillRoots: skillRoots({ ...where.skills, cwd: where.folder }) }
      : {}),
  };
}
export function policyKey(value: SessionPolicy): string {
  return JSON.stringify({
    systemPrompt: value.systemPrompt,
    folder: value.folder,
    skillRoots: value.skillRoots,
    approvalPolicy: value.approvalPolicy,
    commands: value.commands,
    mcpServers: value.mcpServers,
    tools: value.tools.map(
      ({ name, description, inputSchema, deferred, codexApp }) => ({
        name,
        description,
        inputSchema,
        deferred,
        codexApp,
      }),
    ),
  });
}
export function mirrorCalls(
  event: Extract<RuntimeEvent, { type: "message.finished" }>,
  tools: ReadonlySet<string>,
  log: Log,
): AssistantMessage["content"] {
  return event.toolCalls.flatMap((call) => {
    if (!tools.has(call.toolName)) {
      log("chat-runtime.tool.foreign", { toolName: call.toolName });
      return [];
    }
    // pi validates the raw value, including non-object arguments, at the tool boundary.
    return [
      {
        type: "toolCall",
        id: call.callId,
        name: call.toolName,
        arguments: rawArguments(call.input),
      },
    ];
  });
}
function rawArguments(
  input: unknown,
): import("@earendil-works/pi-ai").JsonObject {
  // The public pi type says object; its validator must see the actual malformed input too.
  return input as import("@earendil-works/pi-ai").JsonObject;
}
export function usage(value?: CallUsage): AssistantMessage["usage"] {
  const input = value?.input ?? 0,
    output = value?.output ?? 0,
    cacheRead = value?.cacheRead ?? 0;
  const cacheWrite = (value?.cacheWrite5m ?? 0) + (value?.cacheWrite1h ?? 0);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h: value?.cacheWrite1h ?? 0,
    ...(value?.thinking === undefined ? {} : { reasoning: value.thinking }),
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
