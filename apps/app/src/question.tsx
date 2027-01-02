import { useMemo, useRef } from "react";

import {
	Button,
	isAnswered,
	type QuestionDraft,
	QuestionInput,
	type QuestionItem,
	QuestionView,
	type QuestionViewHandle,
} from "@ace/ui";
import { type Answer, PLAN_ENTER_QUESTIONS, PLAN_ENTER_TOOL, QUESTION_TOOLS } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import type { Tool, Transcript } from "./transcript";
import { underWay } from "./under-way";

type Args = {
	questions: readonly {
		header: string;
		question: string;
		options: readonly { label: string; description: string }[];
		multiple: boolean;
	}[];
};

const EMPTY: QuestionDraft[string] = { mode: "choices", choice: null, options: {}, custom: "" };

/** The newest call that waits on the person's answer, still without its result, while the run that asked it is under way. */
export function pendingQuestion({ items, busy, turn }: Pick<Transcript, "items" | "busy" | "turn">): Tool | undefined {
	const reply = items.findLast((item) => item.kind === "reply");
	if (!reply || !underWay(reply, busy, turn)) return;
	return reply.tools.findLast((tool) => QUESTION_TOOLS.has(tool.name) && !tool.result);
}

/** Answers the agent's pending question; the first submission in the chat wins. */
export function Question({ channel, chat, call, user, mayAnswer, requester = "the agent" }: {
	channel: Listing;
	chat: number;
	call: Tool;
	user: string;
	mayAnswer: boolean;
	/** A plan's agent whose question shows in the chat that planned it. */
	requester?: string;
}) {
	const questions = useMemo<QuestionItem[]>(
		() =>
			(call.name === PLAN_ENTER_TOOL ? PLAN_ENTER_QUESTIONS : (call.args as Args).questions).map((item, index) => ({
				id: `q${index}`,
				header: item.header,
				question: item.question,
				multiple: item.multiple,
				options: item.options.map((option, choice) => ({ id: `o${choice}`, ...option })),
			})),
		[call.name, call.args],
	);
	const [draft, setDraft] = useLocalAtom<QuestionDraft>(() => ({}));
	const [submitting, setSubmitting] = useLocalAtom(() => false);
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	const handle = useRef<QuestionViewHandle>(null);

	const entry = (id: string, value = draft) => value[id] || EMPTY;
	const update = (
		id: string,
		change: (current: QuestionDraft[string]) => Partial<QuestionDraft[string]>,
	) =>
		setDraft((value) => {
			const current = entry(id, value);
			return { ...value, [id]: { ...current, ...change(current) } };
		});

	async function send(request: { op: "answer"; answers: Answer[] } | { op: "skip" }) {
		setSubmitting(true);
		setError(undefined);
		try {
			await host.channel(channel.id, { ...request, chat, call: call.call, author: user });
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setSubmitting(false);
		}
	}

	async function submit() {
		const missing = questions.find((question) => !isAnswered(question, draft[question.id]));
		if (missing) return handle.current?.invalid(missing.id);
		const answers = questions.map((question): Answer => {
			const answer = entry(question.id);
			if (answer.mode === "custom") return { custom: answer.custom };
			return {
				choices: question.options.flatMap((option, index) =>
					(question.multiple ? answer.options[option.id] : answer.choice === option.id)
						? [index]
						: []
				),
			};
		});
		await send({ op: "answer", answers });
	}

	return (
		<QuestionView
			id={call.call}
			count={1}
			requester={requester}
			handle={handle}
			form={{
				definition: { questions },
				view: draft,
				disabled: !mayAnswer || submitting,
				submitting,
				error,
				...(mayAnswer ? {} : { status: "Only the channel owner can answer here" }),
				actions: (
					<Button
						size="sm"
						variant="secondary"
						disabled={!mayAnswer || submitting}
						onClick={() => void send({ op: "skip" })}
					>
						Skip
					</Button>
				),
				choose: (id, option, multiple, checked) =>
					update(id, (current) =>
						multiple
							? { mode: "choices", options: { ...current.options, [option]: checked } }
							: { mode: "choices", choice: option }),
				// The switch to Plan mode takes only Yes or No; written words would have nowhere to go.
				...(call.name === PLAN_ENTER_TOOL ? {} : {
					custom: (question: QuestionItem) => (
						<QuestionInput
							label={question.header}
							name={`question-${call.call}-${question.id}`}
							active={entry(question.id).mode === "custom"}
							value={entry(question.id).custom}
							disabled={!mayAnswer || submitting}
							onActive={() => update(question.id, () => ({ mode: "custom" }))}
							onChange={(custom) => update(question.id, () => ({ mode: "custom", custom }))}
						/>
					),
				}),
				submit,
			}}
		/>
	);
}
