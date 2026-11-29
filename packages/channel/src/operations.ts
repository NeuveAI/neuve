import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ChannelExtension } from "./extensions";
import { type ExternalRef } from "./external-ref";
import { planning, PlanningDoc, type Planning } from "./planning";
import { review, type Review } from "./review";
import { ReviewContextDoc } from "./review-context";

import {ExtensionRequestSchema, type ExtensionRequest} from "./operations-protocol";
export {ExtensionRequestSchema, type ExtensionRequest} from "./operations-protocol";
export const MUTATING = new Set<ExtensionRequest["op"]>(["review-origin-set", "planning-reviewed"]);
export const HOST_ONLY = new Set<ExtensionRequest["op"]>(["review-origin-set", "planning-reviewed"]);

export function channelOperations(options: {review?: Review; planning?: Planning; items?: ExternalRef[]; forkedFrom?: {channel: string; chat: number}}): {
	extension: ChannelExtension;
	handle(request: ExtensionRequest): Promise<unknown>;
} {
	let harness: Harness;
	const resolve = async (chat?: number) => {
		const conversation = await harness.conversation((chat ?? ROOT_CONVERSATION_ID) as ConversationId, context);
		if (!conversation) throw new Error(`No chat ${chat}`);
		return conversation.id;
	};
	return {
		extension: {
			extensions: [review(options.review), ...(options.planning ? [planning(options.planning)] : [])],
			async attach(bound) {
				harness = bound;
				await harness.commit(async (tx) => {
					const doc = await tx.doc(ReviewContextDoc);
					if (options.items?.length && !doc.chats[String(ROOT_CONVERSATION_ID)]) doc.chats[String(ROOT_CONVERSATION_ID)] = options.items;
					if (options.forkedFrom && !doc.forkedFrom) doc.forkedFrom = options.forkedFrom;
				}, context);
			},
		},
		async handle(request) {
			switch (request.op) {
				case "review-origin": return (await harness.snapshot(ReviewContextDoc, context))?.chats[String(await resolve(request.chat))] || [];
				case "review-origin-set": {
					const id = await resolve(request.chat);
					await harness.commit(async (tx) => { const doc = await tx.doc(ReviewContextDoc); doc.chats[String(id)] = request.items; if (request.forkedFrom) doc.forkedFrom = request.forkedFrom; }, context);
					return;
				}
				case "planning-state": return (await harness.snapshot(PlanningDoc, context))?.chats[String(await resolve(request.chat))] || { review: null };
				case "planning-reviewed": {
					const id = await resolve(request.chat);
					await harness.commit(async (tx) => { (await tx.doc(PlanningDoc)).chats[String(id)] = { review: request.review }; }, context);
					return;
				}
			}
		},
	};
}
