import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type ConversationId, type Session } from "@earendil-works/pi-durable";

type Outcome = { cwd: string; text: string };
type PushOutcomes = {
	owed: Record<string, Outcome>;
	/** Acknowledging a notice does not authorize the queued update. Each folder has one pushable ref. */
	refused?: Record<string, string>;
};
const PushOutcomesDoc = defineDoc<PushOutcomes>({
	kind: "neuve.push-outcomes", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: () => ({ owed: {} }),
});

/** Keeps refused updates and their undelivered notices in the channel's conversation history. */
export function pushOutcomeLog(harness: Pick<Session, "commit" | "snapshot">) {
	return {
		async refusal(chat: ConversationId, cwd: string) {
			return (await harness.snapshot(PushOutcomesDoc, chat, context))?.refused?.[cwd];
		},
		async refuse(chat: ConversationId, cwd: string, update: string) {
			await harness.commit(async tx => {
				const doc = await tx.doc(PushOutcomesDoc, chat);
				doc.refused = { ...doc.refused, [cwd]: update };
			}, context);
		},
		async rolledBack(chat: ConversationId, cwd: string, update: string) {
			await harness.commit(async tx => {
				const { refused } = await tx.doc(PushOutcomesDoc, chat);
				if (refused?.[cwd] === update) delete refused[cwd];
			}, context);
		},
		async owed(chat: ConversationId) {
			const doc = await harness.snapshot(PushOutcomesDoc, chat, context);
			return Object.entries(doc?.owed ?? {}).map(([id, outcome]) => ({ id, ...outcome }));
		},
		async failed(chat: ConversationId, id: string, outcome: Outcome): Promise<void> {
			await harness.commit(async tx => { (await tx.doc(PushOutcomesDoc, chat)).owed[id] = outcome; }, context);
		},
		async told(chat: ConversationId, ids: string[]): Promise<void> {
			if (!ids.length) return;
			await harness.commit(async tx => {
				const { owed } = await tx.doc(PushOutcomesDoc, chat);
				for (const id of ids) delete owed[id];
			}, context);
		},
	};
}

/** Keeps both ends of push output within the limit, including any quote prefixes. */
export function boundPushOutput(text: string, prefix = "", limit = 2000): string {
	const lines = text.split(/\r\n|[\n\r\u2028\u2029]/);
	const full = lines.map(line => prefix + line).join("\n");
	if (full.length <= limit) return full;
	const omitted = prefix + "…";
	const remaining = limit - omitted.length - 2;
	const headLimit = Math.floor(remaining / 2);
	const tailLimit = remaining - headLimit;
	const head: string[] = [];
	const tail: string[] = [];
	let used = 0;
	for (const line of lines) {
		const cost = prefix.length + line.length + (head.length ? 1 : 0);
		if (used + cost > headLimit) break;
		head.push(prefix + line);
		used += cost;
	}
	used = 0;
	for (let i = lines.length - 1; i >= head.length; i--) {
		const line = lines[i]!;
		const cost = prefix.length + line.length + (tail.length ? 1 : 0);
		if (used + cost > tailLimit) break;
		tail.push(prefix + line);
		used += cost;
	}
	return [head.join("\n") || prefix + lines[0]!.slice(0, headLimit - prefix.length),
		omitted, tail.reverse().join("\n") || prefix + lines.at(-1)!.slice(-(tailLimit - prefix.length))].join("\n");
}
