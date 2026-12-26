import { defineExtension, defineTool, GenerationTask, hook, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { z } from "zod";

import type { Approvals } from "./approvals";
import { activeInput, OwnerInputDoc } from "./model-settings";
import { STORAGE_TOOL } from "./protocol";
import { toolArguments } from "./tool-arguments";

const location = z.enum(["worktrees", "sandboxes", "projects", "team"]);
const selection = {
	kind: z.enum(["worktrees", "sandboxes"]),
	targets: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(4096).describe("Exact keys from inspect for one kind of storage."),
};
const schema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("inspect"), kind: location.optional() }),
	z.strictObject({ action: z.literal("folder"), kind: location,
		folder: z.string().min(1).max(4096).regex(/^[^\0\r\n]+$/).nullable().optional()
			.describe("Omit to open the system picker, use null for the default, or supply an existing folder the owner named.") }),
	z.strictObject({ action: z.literal("budget"), gib: z.number().positive().nullable().describe("Sandbox budget in GiB, or null to clear it.") }),
	z.strictObject({ action: z.literal("microvms"), enabled: z.boolean() }),
	z.strictObject({ action: z.literal("prune"), ...selection }),
	z.strictObject({ action: z.literal("purge"), ...selection }),
]);

export type ManageStorage = (command: z.infer<typeof schema>, confirm: (message: string) => Promise<boolean>, signal?: AbortSignal) => Promise<unknown>;

/** A local owner turn grants inspection only. Every write waits on a separate recorded decision. */
export function storageTool(manage: ManageStorage, approvals: Approvals, privateChat: () => boolean) {
	return defineExtension({
		name: "neuve-storage",
		hooks: [hook(GenerationTask, {
			beforeRequest: async ({ messages }, api, context) => {
				if (api.conversationId === ROOT_CONVERSATION_ID && privateChat()
					&& (await api.snapshot(OwnerInputDoc, api.conversationId, context))?.input?.localOwner) return;
				return { messages: messages.map(message => message.role === "system" && message.toolsAdded
					? { ...message, toolsAdded: message.toolsAdded.filter(tool => tool.name !== STORAGE_TOOL) } : message) };
			},
		})],
		tools: [defineTool({
			...toolArguments(STORAGE_TOOL, schema),
			description: "Inspect this host's worktrees and microVM sandboxes, choose storage folders, set a sandbox budget, turn microVMs on or off, prune clean items or purge after saving drafts. Only sandboxes count toward the budget. At the limit or with unknown usage, new sandbox starts are blocked. Running sandboxes can grow. Nothing is deleted automatically. Inspect before cleanup. Only request changes the local owner asks for. Each change needs their approval. Report kept items and partial measurements. Never retry a declined action.",
			executionMode: "sequential",
			replay: "unsafe",
			async execute(command, api, context) {
				const chat = api.conversationId;
				const ownerTurn = async () => {
					if (chat !== ROOT_CONVERSATION_ID || !privateChat() || context.abortSignal?.aborted) return;
					return api.commit(async tx => {
						const input = await activeInput(tx, chat);
						return input?.localOwner ? input.requestId : undefined;
					}, context);
				};
				const turn = await ownerTurn();
				if (!turn) throw new Error("Storage is available only in the local owner's attended main chat.");
				const result = await manage(command, async message => {
					if (await ownerTurn() !== turn) return false;
					return await approvals.confirmStorage(chat, message, api.callId, context.abortSignal)
						&& await ownerTurn() === turn;
				}, context.abortSignal);
				return { content: [{ type: "text", text: JSON.stringify(result) }] };
			},
		})],
	});
}
