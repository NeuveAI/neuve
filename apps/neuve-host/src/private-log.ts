import { createHash } from "node:crypto";
import { join } from "node:path";

import type { Fields } from "@ace/channel";

import { config } from "./host-config";
import { carriedPlugins } from "./plugin-manifest";
import { processLog } from "./process-log";

export { failure } from "@ace/channel";

export const { open, log } = processLog({
	private: true,
	directory: () => join(config.home, "logs"),
	debug: () => !!config.environment.NEUVE_HOST_DEBUG,
	diagnostics: (event, fields) => diagnostics(fields, event.startsWith("plugin.")),
});

const metrics = new Set([
	"pid",
	"port",
	"chat",
	"task",
	"submission",
	"created",
	"messages",
	"ms",
	"error",
	"failed",
	"kill",
	"clients",
	"tools",
	"code",
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"cacheWrite1h",
	"reasoning",
	"totalTokens",
	"total",
]);
const identifiers = new Set([
	"proc",
	"channel",
	"call",
	"trace",
	"author",
	"requestId",
	"provider",
	"model",
	"modelId",
	"name",
	"project",
	"url",
	"user",
	"bun",
	"terminal",
	"cwd",
	"path",
	"cycle",
	"batch",
	"build",
	"branch",
	"part",
	"head",
	"approvedPlanId",
	"error",
	"stack",
	"code",
]);
const kinds = new Map<string, readonly string[]>(
	Object.entries({
		plugin: carriedPlugins.map(plugin => plugin.name),
		server: carriedPlugins.flatMap(plugin => Object.keys(plugin.servers)),
		outcome: ["ok", "error", "failed"],
		state: ["starting", "delivered", "unavailable"],
		role: ["implementer", "reviewer"],
		previousChatMode: ["plan", "ace"],
		chatMode: ["plan", "ace"],
		decision: ["allow", "ask", "deny"],
		op: [
			"create",
			"list",
			"close",
			"delete",
			"channel",
			"terminal",
			"review",
			"info",
			"models",
			"say",
			"ask",
			"select",
			"chat",
			"watch",
			"plan",
			"panel-change",
			"plan-approve",
			"plan-comment",
			"plan-comment-reply",
			"plan-comment-edit",
			"plan-comment-remove",
			"plan-comments-send",
			"approval-answer",
			"permissions",
			"changes",
			"patch",
			"stop",
			"build-stop",
			"fetch",
			"chat-file",
			"rename",
			"remove",
		],
		tool: [
			"bash",
			"read",
			"write",
			"live_canvas",
			"plan_write",
			"plan_comment_answer",
			"edit",
			"grep",
			"find",
			"ls",
			"lane",
			"subagent",
			"agent_start",
			"agent_land",
			"agent_message",
			"browser_tabs",
			"browser_inspect",
			"browser_navigate",
		],
		stop: [
			"pending",
			"stop",
			"length",
			"toolUse",
			"error",
			"aborted",
			"deferred",
		],
		reason: [
			"idle", "close", "shutdown", "signal",
			"description exceeds 4096 characters", "reserved input key", "duplicate tool name",
		],
	}),
);

/** Operational records retain correlation hashes and metrics, never session or error payloads. */
function diagnostics(fields: Fields, pluginEvent = false): Fields {
	const kept: Fields = {};
	for (const [key, value] of Object.entries(fields)) {
		const kind = kinds.get(key);
		if (
			metrics.has(key) &&
			(typeof value === "number" || typeof value === "boolean")
		) {
			kept[key] = value;
		} else if (typeof value === "string" && (identifiers.has(key) || kind)) {
			const pluginTool = pluginEvent && key === "tool" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
			if (kind?.includes(value) || pluginTool) kept[key] = value;
			else
				kept[`${key}Hash`] = createHash("sha256").update(value).digest("hex");
		} else if (
			["usage", "cost", "model", "cause"].includes(key) &&
			value &&
			typeof value === "object" &&
			!Array.isArray(value)
		) {
			kept[key] = diagnostics(Object.fromEntries(Object.entries(value)));
		} else if (key === "chats" && Array.isArray(value)) {
			kept[key] = value.filter((id) => typeof id === "number");
		}
	}
	return kept;
}
