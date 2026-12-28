import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	type CommitChange, type Conversation, type ConversationId, type EntryId, type EntryRecord,
	type Harness, ROOT_CONVERSATION_ID, type Storage,
} from "@earendil-works/pi-durable";
import { isRequestFor, workStepId } from "@neuve/runtime/approval";
import { ApprovalRequestsDoc } from "./approvals";
import { failure, type Log } from "./log";
import { DeletionEntry, EditEntry, MessagesDoc } from "./messages";
import { conversationPages, pages } from "./pages";
import type { ApprovalHistory, ApprovalRequest, Event } from "./protocol";
import { human, turnTracker } from "./room";

type Send = (event: Event) => void;
type Run = { listeners: Set<Send>; changed: boolean; duringScan?: EntryRecord[]; done: Promise<void> };
type Chat = { links: Map<string, ApprovalLink>; run?: Run };

/** Sends the full list for each chat with permission requests in the channel and resends it whenever it changes. */
export function channelApprovals(
	harness: Harness, storage: Storage, log: Log,
	conversation: (chat: ConversationId) => Promise<Conversation>,
	readNotices: (chat: ConversationId) => Promise<ReadonlyMap<number, ApprovalHistory["messages"][number]["system"]>>,
) {
	const listeners = new Set<Send>();
	const chats = new Map<ConversationId, Chat>();

	async function watch(send: Send) {
		listeners.add(send);
		const stop = async () => { listeners.delete(send); };
		try {
			for await (const page of conversationPages(harness)) {
				for (const { id } of page) await publish(id, send);
			}
			send({ kind: "live", chat: ROOT_CONVERSATION_ID });
			return { stop };
		} catch (error) {
			await stop();
			throw error;
		}
	}

	function changed(change: CommitChange) {
		if (change.type === "entry") {
			const entry = change.value;
			const state = chats.get(entry.conversationId);
			if (state?.run?.duringScan) state.run.duringScan.push(entry);
			else if (state && updateLinks(state.links, entry)) refresh(entry.conversationId, state.run);
		} else if (change.type === "document" && change.record.kind === ApprovalRequestsDoc.definition.kind
			&& change.record.scope.kind === "conversation") {
			const chat = change.record.scope.conversationId;
			refresh(chat, chats.get(chat)?.run);
		}
	}

	function refresh(chat: ConversationId, run?: Run) {
		if (run) {
			run.changed = true;
			run.listeners = listeners;
		} else if (listeners.size) void publish(chat).catch(error => log("warn", "approvals.publish", failure(error)));
	}

	/** One read per chat. Commits during the read supersede it for all subscribers. */
	function publish(chat: ConversationId, initial?: Send) {
		const state: Chat = chats.get(chat) ?? { links: new Map() };
		if (state.run) {
			if (initial) state.run.listeners.add(initial);
			return state.run.done;
		}
		chats.set(chat, state);
		const run: Run = { listeners: initial ? new Set([initial]) : listeners, changed: false, done: Promise.resolve() };
		state.run = run;
		run.done = deliver();
		return run.done;

		async function deliver() {
			try {
				do {
					run.changed = false;
					const requests = (await harness.snapshot(ApprovalRequestsDoc, chat, context))?.requests;
					if (!requests?.length || run.changed) continue;
					const history = await readHistory(chat, requests, state.links, run).catch(error => {
						log("warn", "approvals.history", { chat, ...failure(error) });
					});
					if (run.changed) continue;
					const latest = await harness.snapshot(ApprovalRequestsDoc, chat, context);
					if (run.changed || !latest) continue;
					const event: Event = {
						kind: "approval-requests", chat, requests: latest.requests.toSorted((a, b) => a.openedAt - b.openedAt),
						...(history && { history }),
					};
					for (const send of run.listeners) {
						if (!listeners.has(send)) continue;
						try { send(event); }
						catch (error) {
							listeners.delete(send);
							if (run.listeners !== listeners) throw error;
						}
					}
				} while (run.changed && listeners.size);
			} finally {
				delete state.run;
				if (!state.links.size) chats.delete(chat);
			}
		}
	}

	async function readHistory(chat: ConversationId, requests: readonly ApprovalRequest[], links: Map<string, ApprovalLink>, run: Run) {
		const pending = requests.filter(request => !links.has(request.requestId));
		if (pending.length) {
			const room = await conversation(chat);
			const entries: EntryRecord[] = [];
			run.duringScan = entries;
			try {
				await linkApprovals(room, pending, links);
			} finally {
				delete run.duringScan;
				for (const entry of entries) {
					if (updateLinks(links, entry)) refresh(chat, run);
				}
			}
			if (run.changed) return;
		}
		const head = (await storage.findLatestHeadMarker(chat, undefined, context))?.head ?? 0;
		const deleted = (await harness.snapshot(MessagesDoc, chat, context))?.deleted;
		const notices = await readNotices(chat);
		const history: ApprovalHistory = { messages: [], origins: Object.create(null) };
		const seen = new Set<EntryId>();
		const read = async (id: EntryId) => (await storage.entry(chat, id, context))?.entry;
		for (const { requestId, state } of requests) {
			if (run.changed) return;
			const { message, step, edit } = links.get(requestId)!;
			const origin: ApprovalHistory["origins"][string] = {};
			if (message !== undefined) {
				origin.message = message;
				if (!seen.has(message)) {
					seen.add(message);
					const original = await read(message);
					const messageData = original && human(original);
					if (messageData) {
						const { at, author, label, text } = messageData;
						const change = edit && await read(edit);
						const system = notices.get(message);
						history.messages.push({
							entry: message, at, author, ...(label && { label }), ...(system && { system }),
							...(deleted?.[message] ? { deleted: true, text: "" }
								: change && EditEntry.is(change) ? { text: change.data.text, edited: change.data.at } : { text }),
						});
					}
				}
			}
			if (step && step.entry >= head) {
				origin.step = { ...step };
				if (step.result !== undefined && state.decision === "allow") {
					const result = (await read(step.result))?.model?.[0];
					if (result?.role === "toolResult" && result.isError) origin.step.failed = true;
				}
			}
			if (origin.message !== undefined || origin.step) history.origins[requestId] = origin;
		}
		return history;
	}

	return { watch, changed };
}

type ApprovalLink = {
	callId: string;
	message?: EntryId;
	edit?: EntryId;
	step?: { entry: EntryId; call: string; result?: EntryId };
};

/** A late call needs its turn looked up. Its result and message edits can be linked directly. */
function updateLinks(links: Map<string, ApprovalLink>, entry: EntryRecord) {
	const model = entry.model?.[0];
	const calls = model?.role === "assistant" ? model.content.filter(block => block.type === "toolCall") : [];
	const action = EditEntry.is(entry) || DeletionEntry.is(entry);
	if (!action && !calls.length && model?.role !== "toolResult") return entry.head !== undefined;
	let changed = entry.head !== undefined;
	for (const [id, link] of links) {
		if (action && link.message === entry.data.target) {
			if (EditEntry.is(entry)) link.edit = entry.id;
			changed = true;
		}
		if (!link.step && calls.some(call => isRequestFor(link, call.id))) {
			links.delete(id);
			changed = true;
		}
		if (model?.role === "toolResult" && link.step?.call === model.toolCallId) {
			link.step.result = entry.id;
			changed = true;
		}
	}
	return changed;
}

/** Scan back to a known turn boundary, then apply the transcript's turn rule in order. */
async function linkApprovals(conversation: Conversation, requests: readonly ApprovalRequest[], links: Map<string, ApprovalLink>) {
	const entries: EntryRecord[] = [];
	const edits = new Map<number, EntryId>();
	const results = new Map<string, EntryId>();
	const steps = new Map<string, EntryId>();
	const stepFor = (request: ApprovalRequest) => steps.get(request.callId) ?? steps.get(workStepId(request.callId));
	const unresolved = requests.toSorted((a, b) => b.openedAt - a.openedAt);
	scan: for await (const page of pages(cursor => conversation.entries({}, 64, cursor, context))) {
		for (const entry of page) {
			const model = entry.model?.[0];
			if (EditEntry.is(entry) && !edits.has(entry.data.target)) edits.set(entry.data.target, entry.id);
			if (model?.role === "toolResult") results.set(model.toolCallId, entry.id);
			if (model?.role === "assistant") {
				for (const block of model.content) {
					if (block.type === "toolCall") steps.set(block.id, entry.id);
				}
			}
			if (model?.role === "assistant" || entry.kind === "pi.user") entries.push(entry);
			if (entry.kind !== "pi.user" || entry.byTaskId !== undefined || !model) continue;
			while (unresolved.length) {
				const oldest = unresolved.at(-1)!;
				if (model.timestamp > oldest.openedAt && stepFor(oldest) === undefined) break;
				unresolved.pop();
			}
			if (!unresolved.length) break scan;
		}
	}
	const advance = turnTracker();
	const turns = new Map<EntryId, EntryId | undefined>();
	const starts: EntryRecord[] = [];
	for (const entry of entries.reverse()) {
		const turn = advance(entry);
		if (turn === entry.id) starts.push(entry);
		turns.set(entry.id, turn);
	}
	for (const request of requests) {
		const { requestId, callId, openedAt } = request;
		const entry = stepFor(request);
		const message = entry !== undefined ? turns.get(entry) : starts.findLast(start => start.model![0]!.timestamp <= openedAt)?.id;
		const link: ApprovalLink = { callId, message, edit: message && edits.get(message) };
		if (entry !== undefined) {
			const call = steps.has(callId) ? callId : workStepId(callId);
			const result = results.get(call);
			link.step = { entry, call, ...(result !== undefined && { result }) };
		}
		links.set(requestId, link);
	}
}
