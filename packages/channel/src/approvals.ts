import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
import type { SystemMessage } from "@earendil-works/pi-ai";
import type { SessionPolicy } from "@neuve/runtime";
import { AgentDoc, ToolTask, defineDoc, defineExtension, GenerationTask, hook, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { ApprovalRequestsDefinition, ChannelRefusal, STORAGE_TOOL, type ApprovalRequest, type ApprovalRequestsState, type ChannelPermissions, type Event, type Request } from "./protocol";
import type { Dismissed, PersonWaits } from "./questions";
import { commandDecision } from "./permissions";
import type { Log } from "./log";
import { isAgent } from "./room";

export const ATTENDED_SECTION = "neuve.chat.request-attended";
export const ApprovalRequestsDoc = defineDoc<ApprovalRequestsState>(ApprovalRequestsDefinition);
type Person = { by: string; label?: string };
type StopListener = (chat: ConversationId, person: Person) => Promise<void>;
type LocalRequest = { chat: ConversationId; ownerOnly: boolean; stoppedBy?: Person; resolve(allowed: boolean): void };

export type ApprovalAdmission = {
	/** Stop waits for the listener before it aborts the conversation. */
	onStop?(listener: StopListener): void;
	/** Only providers handled by the bridge receive the attendance section. */
	requestAttendance?(owns: (provider: string) => boolean): void;
	/** The runtime calls record only after delivering the answer. */
	onApprovalAnswer?(send: SendApprovalAnswer): void;
	commandPermissions?(chat: ConversationId, folder: string | undefined): NonNullable<SessionPolicy["commands"]>;
	agentAdmission?(chat: ConversationId): {
		queued(): Promise<void>;
		admitted(): Promise<void>;
	} | undefined;
};

type ApprovalAnswer = Extract<Request, { op: "approval-answer" }> & { label?: string };
type SendApprovalAnswer = (
	chat: ConversationId,
	answer: Pick<ApprovalAnswer, "requestId" | "decision">,
	record: () => Promise<void>,
) => Promise<boolean>;

const AttendanceDoc = defineDoc<{ attended: boolean }>({
	kind: "neuve.chat-attendance", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: () => ({ attended: false }),
});

export function requirePerson(author: string) {
	if (isAgent(author)) throw new ChannelRefusal("person_required", "Only a person can answer this request.");
}

function closedReason(state: Extract<ApprovalRequest["state"], { kind: "closed" }>): string {
	switch (state.reason) {
		case "turn-ended": return "This request closed when its turn ended.";
		case "runtime-resolved": return "This request was withdrawn before an answer.";
		case "stopped": return "This request closed when the chat was stopped.";
		case "restarted": return "This request closed when Neuve restarted.";
		case "message": return "This request closed because a message was sent instead.";
	}
}

async function openApproval(harness: Harness, chat: ConversationId, answer: ApprovalAnswer, record = false) {
	await harness.commit(async tx => {
		const doc = await tx.doc(ApprovalRequestsDoc, chat);
		const request = doc.requests.find(record => record.requestId === answer.requestId);
		if (!request) throw new Error("This request could not be found in this chat.");
		const { state } = request;
		if (state.kind === "closed") throw new Error(closedReason(state));
		if (state.kind === "answered") {
			const choice = state.decision === "allow" ? "Allow" : "Deny";
			throw new Error(`This request already has an answer. It was ${choice}.`);
		}
		if (record) request.state = { kind: "answered", by: answer.author, ...(answer.label && { label: answer.label }), at: Date.now(), decision: answer.decision };
	}, context);
}

export async function watchApprovals(harness: Harness, chat: ConversationId, send: (value: Event) => void) {
	await harness.commit(async tx => void await tx.doc(ApprovalRequestsDoc, chat), context);
	const watch = (await harness.watchDoc(ApprovalRequestsDoc, chat, context))!;
	const publish = (value: typeof watch.value) => send({
		kind: "approval-requests", chat,
		requests: (value?.requests ?? []).toSorted((a, b) => a.openedAt - b.openedAt),
	});
	try {
		publish(watch.value);
		watch.start(async value => publish(value));
		return watch;
	} catch (error) {
		await watch.stop();
		throw error;
	}
}

export class Approvals {
	#waiting = new Map<ConversationId, { ids: ReadonlySet<string>; wait: ReturnType<PersonWaits["listen"]>; dismiss: (sender: Dismissed) => void }>();
	#pending = new Set<Promise<void>>();
	#admitting = new Map<ConversationId, Promise<unknown>>();
	#localRequests = new Map<string, LocalRequest>();
	#closing = false;
	#stop?: StopListener;
	#send?: SendApprovalAnswer;
	#runtimeModels?: (provider: string) => boolean;

	constructor(
		private readonly waits: PersonWaits,
		private readonly report: (error: unknown) => void,
		private readonly channel: () => {
			harness: Harness; permissions: ChannelPermissions; project: string; log: Log;
			coordinates(chat: number): boolean;
			planBranch(chat: number, folder: string): string | undefined;
		},
		private readonly serialize: (chat: ConversationId, work: () => Promise<void>) => Promise<void>,
	) {}

	registerAnswer(send: SendApprovalAnswer) {
		this.#send = send;
	}

	async answer(harness: Harness, chat: ConversationId, answer: ApprovalAnswer & { localOwner?: true }) {
		const { requestId, decision } = answer;
		const pending = this.#localRequests.get(requestId);
		if (pending?.chat === chat) {
			if (pending.ownerOnly && !answer.localOwner) throw new Error("Only the local owner can answer this storage request.");
			return openApproval(harness, chat, answer, true);
		}
		await openApproval(harness, chat, answer);
		if (await this.#send?.(chat, { requestId, decision }, () => openApproval(harness, chat, answer, true))) return;
		await openApproval(harness, chat, answer);
		throw new Error("This answer could not be delivered, so it was not applied.");
	}

	async attended(read: Pick<Harness, "snapshot">, chat: ConversationId, context: Context) {
		await this.#admitting.get(chat)?.catch(() => {});
		return (await read.snapshot(AttendanceDoc, chat, context))?.attended ?? false;
	}

	commands(chat: ConversationId, lane: string | undefined): NonNullable<SessionPolicy["commands"]> {
		const { harness, permissions, coordinates, planBranch, project, log } = this.channel();
		const decide = (command: string, folder: string, onUnreadableAsk?: () => void) =>
			commandDecision(command, this.channel().permissions, coordinates(chat), {
				folder, lane: lane ?? project, project, planBranch: planBranch(chat, folder),
			}, onUnreadableAsk);
		return {
			fullAccess: permissions.mode === "full-access",
			hasAllow: permissions.allow.length > 0,
			allows: (command, folder) => decide(command, folder) === "allow",
			check: async (command, folder, call, signal) => {
				let unreadable = false;
				const decision = decide(command, folder, () => { unreadable = true; });
				if (decision === "default") return;
				log("info", "command.permission", { chat, call, decision: typeof decision === "string" ? decision : "deny" });
				if (typeof decision !== "string") return decision.deny;
				if (decision === "allow") return;
				if (!await this.attended(harness, chat, context)) {
					const skipped = "This command needs a person’s permission. Continue without it or ask the owner to run it in an attended chat.";
					if (!unreadable) return skipped;
					return skipped + " Ace could not read this command, so write the program name and arguments literally or run the inner command directly.";
				}
				return await this.#request(harness, chat, { command, folder }, call, signal)
					? undefined : "The command was not allowed. Continue without it.";
			},
		};
	}

	confirmStorage(chat: ConversationId, message: string, callId: string, signal?: AbortSignal) {
		return this.#request(this.channel().harness, chat, { message }, callId, signal);
	}

	/** A local tool and a runtime hook wait on the same recorded answer as a runtime request. */
	async #request(harness: Harness, chat: ConversationId, input: { command: string; folder: string } | { message: string }, callId: string, signal?: AbortSignal) {
		const requestId = crypto.randomUUID();
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const abort = () => resolve(false);
		if (signal?.aborted || this.#closing) return false;
		const pending: LocalRequest = { chat, ownerOnly: "message" in input, resolve };
		this.#localRequests.set(requestId, pending);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			await harness.commit(async tx => {
				const doc = await tx.doc(ApprovalRequestsDoc, chat);
				doc.requests.push({
					requestId, callId, input, openedAt: Date.now(), state: { kind: "open" },
					...("message" in input
						? { toolName: STORAGE_TOOL, asked: { kind: "server-prompt", server: "Storage", ...input } as const }
						: { work: "command" as const, asked: { kind: "command", ...input } as const }),
				});
			}, context);
			return await promise;
		} finally {
			signal?.removeEventListener("abort", abort);
			this.#localRequests.delete(requestId);
			if (signal?.aborted || this.#closing) await harness.commit(async tx => {
				const request = (await tx.doc(ApprovalRequestsDoc, chat)).requests.find(r => r.requestId === requestId);
				if (request?.state.kind !== "open") return;
				request.state = pending.stoppedBy
					? { kind: "closed", reason: "stopped", ...pending.stoppedBy, at: Date.now() }
					: { kind: "closed", reason: this.#closing ? "restarted" : "turn-ended", at: Date.now() };
			}, context);
		}
	}

	readonly extension = defineExtension({
		name: "neuve-chat-attendance",
		hooks: [hook(GenerationTask, {
			beforeRequest: async ({ messages }, api, context) => {
				const attended = await this.attended(api, api.conversationId, context);
				const marker: SystemMessage = {
					role: "system", content: "", timestamp: messages.at(-1)?.timestamp ?? 0,
					sections: { [ATTENDED_SECTION]: String(attended) },
				};
				return { messages: [...messages, marker] };
			},
		}), hook(ToolTask, {
			beforeTool: async (call, api, scope) => {
				if (call.name !== "bash" || typeof call.arguments.command !== "string") return;
				const chat = api.conversationId;
				const folder = (await api.snapshot(AgentDoc, chat, scope))?.cwd || this.channel().project;
				const block = await this.commands(chat, folder).check(call.arguments.command, folder, call.id, scope.abortSignal);
				if (block) return { block };
			},
		})],
	});

	async admit<T>(harness: Harness, chat: ConversationId, attended: boolean | undefined, settled: Promise<unknown>, submit: () => Promise<T>): Promise<T> {
		if (attended === undefined) return submit();
		this.#admitting.set(chat, settled);
		let previous: boolean | undefined;
		try {
			previous = await harness.commit(async tx => {
				const doc = await tx.doc(AttendanceDoc, chat);
				const before = doc.attended;
				doc.attended = attended;
				return before;
			}, context);
			return await submit();
		} catch (error) {
			if (previous !== undefined && previous !== attended) {
				const restore = previous;
				try {
					await harness.commit(async tx => { (await tx.doc(AttendanceDoc, chat)).attended = restore; }, context);
				} catch (rollback) {
					throw new AggregateError([error, rollback], "The chat could not restore attendance after the message failed.");
				}
			}
			throw error;
		} finally {
			this.#admitting.delete(chat);
		}
	}

	registerStop(stop: StopListener) {
		this.#stop = stop;
	}

	registerRuntimeModels(owns: (provider: string) => boolean) {
		this.#runtimeModels = owns;
	}

	receivesAttendance(provider: string) {
		return this.#runtimeModels?.(provider) ?? false;
	}

	async stop(chat: ConversationId, person: Person) {
		for (const pending of this.#localRequests.values()) if (pending.chat === chat) pending.stoppedBy = person;
		await this.#stop?.(chat, person);
	}

	changed(harness: Harness, chat: ConversationId, value: ApprovalRequestsState | null) {
		if (this.#closing) return;
		for (const { requestId, state } of value?.requests ?? []) {
			const pending = this.#localRequests.get(requestId);
			if (pending?.chat === chat && state.kind !== "open") pending.resolve(state.kind === "answered" && state.decision === "allow");
		}
		const ids = new Set(value?.requests.filter(request => request.state.kind === "open").map(request => request.requestId));
		const previous = this.#waiting.get(chat);
		if (!ids.size) {
			previous?.wait.stop(true);
			this.#waiting.delete(chat);
			return;
		}
		if (previous) {
			previous.ids = ids;
		} else {
			const dismiss = ({ dismissedBy: by, label }: Dismissed) => {
				const waiting = this.#waiting.get(chat)?.ids;
				if (!waiting || this.#closing) return;
				// The commit listener must return before asking pi to commit another document.
				const task = Promise.resolve().then(() => this.serialize(chat, () => harness.commit(async tx => {
					const doc = await tx.doc(ApprovalRequestsDoc, chat);
					for (const request of doc.requests) {
						if (request.state.kind === "open" && waiting.has(request.requestId))
							request.state = { kind: "closed", reason: "message", by, ...(label && { label }), at: Date.now() };
					}
				}, context))).catch(this.report);
				this.#pending.add(task);
				void task.finally(() => this.#pending.delete(task));
			};
			const wait = this.waits.listen(chat, "approval", dismiss);
			this.#waiting.set(chat, { ids, wait, dismiss });
			wait.start();
		}
		const sender = this.waits.queued(chat, "approval");
		if (sender) this.#waiting.get(chat)?.dismiss(sender);
	}

	async close() {
		this.#closing = true;
		for (const pending of this.#localRequests.values()) pending.resolve(false);
		for (const { wait } of this.#waiting.values()) wait.stop();
		this.#waiting.clear();
		await Promise.allSettled(this.#pending);
	}
}
