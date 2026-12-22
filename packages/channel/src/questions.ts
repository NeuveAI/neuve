import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTool,
	type Extension,
	type Harness,
	InboxDoc,
	type InboxState,
	LiveDoc,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";

import { requirePerson } from "./approvals";
import { PLAN_ENTER_TOOL, QUESTION_TOOLS, type Answer, type RunEnd } from "./protocol";
import * as room from "./room";

const MAX_CUSTOM = 4000;

type Item = {
	header: string;
	question: string;
	options: { label: string; description: string }[];
	multiple: boolean;
};

type Answered = { question: string; choices: string[] } | { question: string; custom: string };

/** Who answered, or with `skipped`, who declined to; a skip records no answers. */
type Recorded = { author: string; label?: string; at: number; answers: Answered[]; skipped?: true };

type Dismissed = { dismissedBy: string; label: string | undefined };
type Reply = Recorded | Dismissed;

/** Each pending question and its submitted answer, keyed by call ID. */
export const QuestionsDoc = defineDoc<{
	questions: Record<string, {
		items: Item[];
		answer?: Recorded;
	}>;
}>({
	kind: "ace.questions",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ questions: {} }),
});

const Parameters = Type.Object({
	questions: Type.Array(
		Type.Object({
			header: Type.String({ minLength: 1, maxLength: 80, description: "A short tab label" }),
			question: Type.String({ minLength: 1, maxLength: 1000 }),
			options: Type.Array(
				Type.Object({
					label: Type.String({ minLength: 1, maxLength: 200 }),
					description: Type.String({ maxLength: 1000 }),
				}, { additionalProperties: false }),
				{ minItems: 1, maxItems: 20 },
			),
			multiple: Type.Boolean({ description: "Whether more than one option may be chosen" }),
		}, { additionalProperties: false }),
		{ minItems: 1, maxItems: 10 },
	),
}, { additionalProperties: false });

function dismissed(author: string): ToolExecutionResult {
	return {
		content: [{
			type: "text",
			text:
				`Not answered: ${author} sent a message to this chat instead. Read it before asking again.`,
		}],
	};
}

type Queued = { question?: Dismissed; approval?: string };
type WaitKind = keyof Queued;

/** Questions accept any queued input. Approvals require a person's invocation. */
function queued(state: Readonly<InboxState> | null | undefined): Queued {
	const authors: Queued = {};
	for (const item of state?.items ?? []) {
		if (item.mode === "write") continue;
		const author = room.input(item.content).author;
		authors.question ??= { dismissedBy: author, label: room.savedDisplay(item.content) };
		const first = typeof item.content === "string" ? item.content : item.content[0];
		const text = typeof first === "string" ? first : first?.type === "text" ? first.text : undefined;
		if (!room.isAgent(author) && text?.startsWith(`${author}: `)) {
			authors.approval = author;
			break;
		}
	}
	return authors;
}

type WaitPhase = Extract<RunEnd["outcome"], "question" | "answered">;
type Wait = { kind: WaitKind; dismiss: (author: string, label?: string) => void; active: boolean };

/** A chat can wait on a question and a runtime request at the same time. */
export class PersonWaits {
	#queued = new Map<ConversationId, ReturnType<typeof queued>>();
	#waiting = new Map<ConversationId, Set<Wait>>();
	constructor(private readonly onWait: (chat: ConversationId, phase: WaitPhase) => void) {}

	inbox(chat: ConversationId, state: Readonly<InboxState> | null | undefined) {
		const authors = queued(state);
		if (!authors.question) return void this.#queued.delete(chat);
		this.#queued.set(chat, authors);
		for (const wait of this.#waiting.get(chat) ?? []) {
			if (wait.kind === "question") wait.dismiss(authors.question.dismissedBy, authors.question.label);
			else if (authors.approval) wait.dismiss(authors.approval);
		}
	}

	queued<K extends WaitKind>(chat: ConversationId, kind: K): Queued[K] | undefined {
		return this.#queued.get(chat)?.[kind];
	}

	listen(chat: ConversationId, kind: WaitKind, dismiss: Wait["dismiss"]) {
		let waits = this.#waiting.get(chat);
		if (!waits) this.#waiting.set(chat, waits = new Set());
		const active = waits;
		const wait = { kind, dismiss, active: false };
		active.add(wait);
		const marked = () => [...active].some(source => source.active);
		return {
			start: (notify = true) => {
				const first = !marked();
				wait.active = true;
				if (first && notify) this.onWait(chat, "question");
			},
			stop: (answered = false) => {
				if (!active.delete(wait)) return;
				if (!active.size) this.#waiting.delete(chat);
				if (answered && wait.active && !marked()) this.onWait(chat, "answered");
			},
		};
	}
}

/**
 * The agent asks the chat's participants and waits on a question card. The pending record and any
 * answer live in `QuestionsDoc`, so a rerun after a restart finds both instead of asking again.
 * Stop and Kill abort the wait; a queued message dismisses it, so the run reads that message
 * instead of blocking it behind the question.
 */
export class Questions {
	#waits: PersonWaits;

	/** `onAsk` hears when a chat starts waiting on a question and when an answer or message ends it. */
	constructor(waits: PersonWaits | ((chat: ConversationId, phase: WaitPhase) => void), private readonly people?: room.People) {
		this.#waits = waits instanceof PersonWaits ? waits : new PersonWaits(waits);
	}

	inbox(chat: ConversationId, state: InboxState | null | undefined) {
		this.#waits.inbox(chat, state);
	}

	ask = async (items: readonly Item[], api: ToolExecutionApi, context: Context): Promise<Reply> => {
		const chat = api.conversationId;
		const call = api.callId;
		const { promise, resolve, reject } = Promise.withResolvers<Reply>();
		// Listen before reading the inbox, so a message queued in between is not missed.
		const waiting = this.#waits.listen(chat, "question", (author, label) => resolve({ dismissedBy: author, label }));
		try {
			const before = this.#waits.queued(chat, "question")
				|| queued(await api.snapshot(InboxDoc, chat, context)).question;
			if (before) return before;
			const created = await api.commit(async (tx) => {
				const doc = await tx.doc(QuestionsDoc, chat);
				if (doc.questions[call]) return false;
				doc.questions[call] = { items: [...items] };
				return true;
			}, context);
			waiting.start(created);
			const watch = (await api.watchDoc(QuestionsDoc, chat, context))!;
			const settle = (value: typeof watch.value) => {
				const answer = value?.questions[call]?.answer;
				if (answer) resolve(answer);
			};
			const abort = () => reject(context.abortSignal!.reason);
			context.abortSignal?.addEventListener("abort", abort, { once: true });
			try {
				if (context.abortSignal?.aborted) abort();
				settle(watch.value);
				watch.start(async (value) => settle(value));
				const result = await promise;
				waiting.stop(true);
				return result;
			} finally {
				context.abortSignal?.removeEventListener("abort", abort);
				await watch.stop();
			}
		} finally {
			waiting.stop();
		}
	};

	readonly extension: Extension = defineExtension({
		name: "ace-questions",
		tools: [
			defineTool({
				name: "question",
				description:
					"Ask the people in this chat one or more multiple-choice questions and wait for their answer. Each question also accepts a custom written answer. Ask only when you are blocked on a decision that is theirs to make, and batch related questions into one call.",
				parameters: Parameters,
				// A rerun finds the question it recorded, or the answer someone already gave.
				replay: "safe",
				execute: async (args, api, context) => {
					const reply = await this.ask(args.questions, api, context);
					return "dismissedBy" in reply ? dismissed(room.display(reply.dismissedBy, this.people, reply.label)) : answered(reply, this.people);
				},
			}),
		],
		sections: [{
			key: "ace-questions",
			render: () =>
				"When you need a decision from the people in this chat, use the question tool instead of ending your turn with a question. People may answer by sending a message instead; if they do, read it and continue.",
		}],
	});
}

function answered(answer: Recorded, people?: room.People): ToolExecutionResult {
	const who = room.display(answer.author, people, answer.label);
	if (answer.skipped) {
		return {
			content: [{
				type: "text",
				text:
					`Not answered: ${who} skipped the question. Continue without their answer, or explain what you need before asking again.`,
			}],
		};
	}
	return {
		content: [{
			type: "text",
			text: JSON.stringify({ answeredBy: who, answers: answer.answers }),
		}],
	};
}

/**
 * Record `answers` to a pending question, or with `answers` null, that `author` skipped it; the
 * first submission wins. A written `answers` string answers every item with that text, and with no
 * `call`, the chat's newest open question.
 */
export async function answer(
	harness: Harness,
	chat: ConversationId,
	call: string | undefined,
	author: string,
	answers: readonly Answer[] | string | null,
	context: Context,
	people?: room.People,
): Promise<void> {
	const live = await harness.snapshot(LiveDoc, chat, context);
	// A slot pi has not resumed yet after a restart still takes the answer its rerun will find.
	const open = (value: { name: string; status: string }) =>
		QUESTION_TOOLS.has(value.name) && value.status !== "done";
	const slot = call === undefined
		? live?.tools?.findLast(open)
		: live?.tools?.find((value) => value.callId === call);
	if (!slot || !open(slot)) {
		throw new Error(
			call === undefined ? "No question is waiting" : "This question is no longer open",
		);
	}
	if (slot.name === PLAN_ENTER_TOOL) requirePerson(author);
	await harness.commit(async (tx) => {
		const doc = await tx.doc(QuestionsDoc, chat);
		const pending = doc.questions[slot.callId];
		if (!pending) throw new Error("This question is no longer open");
		if (pending.answer) throw new Error(`Already answered by ${room.display(pending.answer.author, people, pending.answer.label)}`);
		const label = room.label(author, people);
		const by = { author, ...(label && { label }), at: Date.now() };
		if (answers === null) {
			pending.answer = { ...by, answers: [], skipped: true };
			return;
		}
		const given = typeof answers === "string"
			? pending.items.map((): Answer => ({ custom: answers }))
			: answers;
		if (slot.name === PLAN_ENTER_TOOL && given.some(value => "custom" in value)) {
			throw new Error("Choose Yes or No for Plan mode.");
		}
		if (given.length !== pending.items.length) throw new Error("Answer every question");
		const recorded = pending.items.map((item, index): Answered => {
			const value = given[index]!;
			if ("custom" in value) {
				const custom = value.custom.trim();
				if (!custom) throw new Error(`${item.header} needs an answer`);
				if (custom.length > MAX_CUSTOM) {
					throw new Error(`${item.header} is longer than ${MAX_CUSTOM} characters`);
				}
				return { question: item.question, custom };
			}
			const choices = [...new Set(value.choices)].map((choice) => item.options[choice]?.label);
			if (!choices.length || choices.some((label) => label === undefined)) {
				throw new Error(`${item.header} needs an answer`);
			}
			if (!item.multiple && choices.length > 1) {
				throw new Error(`${item.header} takes one answer`);
			}
			return { question: item.question, choices: choices as string[] };
		});
		pending.answer = { ...by, answers: recorded };
	}, context);
}
