import type { Options, Log } from "@ace/channel";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ConversationBusy, LiveDoc, type ConversationId, type SubmissionId } from "@earendil-works/pi-durable";
import type { Isolates, PushFailure } from "./isolate";
import { boundPushOutput } from "./push-outcomes";

type Feed = NonNullable<Options["feed"]>;

function quoteFailures(failures: PushFailure[]): string {
	const text = [...new Set(failures.map((failure) => failure.text.trim()))].join("\n\n");
	return boundPushOutput(text, "> ");
}

/** After an idle push, submits all untold failures in one note to an available, unstopped chat. */
export function pushNotes(isolates: Pick<Isolates, "idle" | "untold"> & Partial<Pick<Isolates, "waitPushAcknowledgements">>, available: () => boolean, log: Log, paused?: () => boolean): { feed: Feed; onIdle(chat: ConversationId): Promise<void>; resume(): Promise<void> } {
	let binding: Parameters<Feed> | undefined;
	let pending = 0;
	const turns = new Map<ConversationId, SubmissionId>();
	const stopped = new Set<ConversationId>();
	const deferred = new Set<ConversationId>();
	const stop = (chat: ConversationId) => {
		deferred.delete(chat);
		stopped.add(chat);
	};
	const peek = (chat: ConversationId) => isolates.untold(chat, () => false);
	const skip = (chat: ConversationId, reason: string) => log("info", "isolate.push.note.skipped", { chat, reason });
	const feed: Feed = async (harness, submitInput) => {
		binding = [harness, submitInput];
		const unsubscribe = harness.subscribeCommits(({ changes }) => {
			for (const change of changes) {
				if (change.type !== "submission" || change.value.type !== "input") continue;
				const input = change.value;
				if (input.status === "placed") {
					deferred.delete(input.conversationId);
					turns.set(input.conversationId, input.id);
					stopped.delete(input.conversationId);
				} else if (input.status === "unanswered" && (input.reason === "aborted" || input.reason === "reset")
					&& (turns.get(input.conversationId) ?? input.id) === input.id) {
					stop(input.conversationId);
				}
			}
		});
		return { stop, pending: () => pending > 0 || deferred.size > 0, async close() { binding = undefined; unsubscribe(); } };
	};
	const notes = {
		feed,
		async resume(): Promise<void> {
			const chats = [...deferred];
			deferred.clear();
			await Promise.all(chats.map(chat => notes.onIdle(chat, true)));
		},
		async onIdle(chat: ConversationId, retry = false): Promise<void> {
			const turn = turns.get(chat);
			pending++;
			try {
				const ended = retry || await isolates.idle(chat).then(() => true, (error: unknown) => {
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
				const ids = new Set(failures.map(({ id }) => id));
				const key = `neuve.push-outcome:${[...ids].sort().join(":")}`;
				const matches = (entry: PushFailure) => ids.has(entry.id);
				if (await harness.commit(tx => tx.submissionByRequest(chat, key), context)) {
					isolates.untold(chat, matches);
					await isolates.waitPushAcknowledgements?.(chat);
					return;
				}
				const canSubmit = () => {
					if (binding !== current || !available() || stopped.has(chat)
						|| turns.get(chat) !== turn || peek(chat).filter(matches).length !== ids.size) return false;
					if (!paused?.()) return true;
					// The outcome stays unacknowledged. Resume only delivery, never another guest stop.
					deferred.add(chat);
					return false;
				};
				const submission = await submitInput(conversation, {
					type: "input", whenBusy: "reject", requestId: key,
					content: `[Neuve system note] A push of your commits failed after your turn ended. Its output:\n${quoteFailures(failures)}\n\nTell the person what failed.`,
				}, context, canSubmit);
				if (!submission) return skip(chat, "no longer eligible");
				isolates.untold(chat, matches);
				await isolates.waitPushAcknowledgements?.(chat);
			} catch (error) {
				if (error instanceof ConversationBusy) skip(chat, "newer turn");
				else log("warn", "isolate.push.note.failed", { chat, message: error instanceof Error ? error.message : String(error) });
			} finally {
				pending--;
			}
		},
	};
	return notes;
}
