import type { Options, Log } from "@ace/channel";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ConversationBusy, LiveDoc, type ConversationId, type SubmissionId } from "@earendil-works/pi-durable";
import type { Isolates, PushFailure } from "./isolate";

type Feed = NonNullable<Options["feed"]>;

/** After an idle push, submits at most one untold failure to an available, unstopped chat. */
export function pushNotes(isolates: Pick<Isolates, "idle" | "untold">, available: () => boolean, log: Log) {
	let binding: Parameters<Feed> | undefined;
	let pending = 0;
	const turns = new Map<ConversationId, SubmissionId>();
	const stopped = new Set<ConversationId>();
	const peek = (chat: ConversationId) => isolates.untold(chat, () => false);
	const skip = (chat: ConversationId, reason: string) => log("info", "isolate.push.note.skipped", { chat, reason });
	const feed: Feed = async (harness, submitInput) => {
		binding = [harness, submitInput];
		const unsubscribe = harness.subscribeCommits(({ changes }) => {
			for (const change of changes) {
				if (change.type !== "submission" || change.value.type !== "input") continue;
				const input = change.value;
				if (input.status === "placed") {
					turns.set(input.conversationId, input.id);
					stopped.delete(input.conversationId);
				} else if (input.status === "unanswered" && (input.reason === "aborted" || input.reason === "reset")
					&& (turns.get(input.conversationId) ?? input.id) === input.id) {
					stopped.add(input.conversationId);
				}
			}
		});
		return { pending: () => pending > 0, async close() { binding = undefined; unsubscribe(); } };
	};
	return {
		feed,
		async onIdle(chat: ConversationId): Promise<void> {
			const turn = turns.get(chat);
			pending++;
			try {
				const ended = await isolates.idle(chat).then(() => true, (error: unknown) => {
					log("warn", "isolate.stop.failed", { chat, message: error instanceof Error ? error.message : String(error) });
					return false;
				});
				if (!ended) return;
				const failures = peek(chat);
				if (!failures.length) return;
				const current = binding;
				if (!current || !available()) return skip(chat, "unavailable");
				if (stopped.has(chat)) return skip(chat, "stopped");
				const [harness, submitInput] = current;
				const conversation = await harness.conversation(chat, context);
				if (!conversation) return skip(chat, "chat unavailable");
				if (turns.get(chat) !== turn || (await harness.snapshot(LiveDoc, chat, context))?.run) return skip(chat, "newer turn");
				for (const failure of failures) {
					const key = `neuve.push-outcome:${failure.id}`;
					const matches = (entry: PushFailure) => entry.id === failure.id;
					if (await harness.commit(tx => tx.submissionByRequest(chat, key), context)) {
						isolates.untold(chat, matches);
						continue;
					}
					const canSubmit = () => binding === current && available() && !stopped.has(chat) && turns.get(chat) === turn && peek(chat).some(matches);
					const submission = await submitInput(conversation, {
						type: "input", whenBusy: "reject", requestId: key,
						content: `[Neuve system note] ${failure.text.trim()} Tell the person what failed.`,
					}, context, canSubmit);
					if (!submission) return skip(chat, "no longer eligible");
					isolates.untold(chat, matches);
					return;
				}
			} catch (error) {
				if (error instanceof ConversationBusy) skip(chat, "newer turn");
				else log("warn", "isolate.push.note.failed", { chat, message: error instanceof Error ? error.message : String(error) });
			} finally {
				pending--;
			}
		},
	};
}
