import {
	type ComponentPropsWithRef,
	type KeyboardEvent,
	type ReactNode,
	type Ref,
	useImperativeHandle,
	useLayoutEffect,
} from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { Button } from "../../ui/button";
import { pressOnce } from "../../lib/press-once";
import { cn } from "../../lib/utils";

import { RequestAnswerFooter, RequestCard, RequestCardBody, RequestCardHead } from "./card";

import { CHOICE, OPTION } from "./question-input";
import { isAnswered } from "./question-state";

export type QuestionItem = {
	id: string;
	header: string;
	question: string;
	options: { id: string; label: string; description: string }[];
	multiple: boolean;
};
export type QuestionDraft = Record<string, {
	mode: "choices" | "custom";
	choice: string | null;
	options: Record<string, boolean>;
	custom: string;
}>;
type QuestionForm = {
	definition: { questions: QuestionItem[] };
	view?: QuestionDraft;
	disabled: boolean;
	submitting: boolean;
	syncing?: boolean;
	error?: string;
	validation?: string;
	status?: string;
	actions?: ReactNode;
	choose: (id: string, option: string, multiple: boolean, checked: boolean) => void;
	focus?: (id: string, field: "choices" | "custom") => void;
	blur?: () => void;
	submit: () => void | Promise<void>;
	retry?: () => void;
	custom?: (question: QuestionItem) => ReactNode;
	presence?: (id: string) => { count: number; content: ReactNode } | undefined;
};
export type QuestionViewHandle = { invalid: (id: string) => void };
type QuestionViewProps = Omit<ComponentPropsWithRef<"section">, "id" | "title"> & {
	id: string;
	count: number;
	requester: ReactNode;
	title?: string;
	form: QuestionForm;
	handle?: Ref<QuestionViewHandle>;
};

/** Controlled questionnaire presentation; transport and shared editing stay in adapters. */
export function QuestionView(
	{ id, count, requester, title = "Neuve needs your input", form, handle, className, ...props }:
		QuestionViewProps,
) {
	let [selected, setActive] = useLocalAtom<string | undefined>(() => undefined);
	let [focusRequest, setFocusRequest] = useLocalAtom<{
		id: string;
		target: "tab" | "answer";
	} | undefined>(() => undefined);
	function invalid(id: string) {
		setActive(id);
		setFocusRequest({ id, target: "tab" });
	}
	let { definition, view, syncing, blur } = form;
	useImperativeHandle(handle, () => ({ invalid }));
	let active = definition.questions.some(question => question.id === selected)
		? selected
		: definition.questions[0]?.id;

	useLayoutEffect(() => {
		if (!active) return;
		let target = focusRequest?.id === active ? focusRequest.target : undefined;
		let tab = document.getElementById(tabId(active));
		tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
		if (target === "tab") tab?.focus();
		else if (target === "answer") {
			let panel = document.getElementById(panelId());
			let options = panel
				? [
					...panel.querySelectorAll<HTMLInputElement>(
						'input[type="radio"], input[type="checkbox"]',
					),
				].filter(input => !input.disabled)
				: [];
			(options.find(input => input.checked) ?? options[0])?.focus();
		}
		if (target) setFocusRequest(undefined);
	}, [active, focusRequest, id]);

	let questions = definition.questions;
	let index = Math.max(0, questions.findIndex(question => question.id === active));
	let question = questions[index];
	let tabs = questions.length > 1;

	function tabId(question: string) {
		return `question-tab-${id}-${question}`;
	}

	function panelId() {
		return `question-panel-${id}`;
	}

	function select(next: number, moveFocus?: "tab" | "answer") {
		let question = questions[next];
		if (!question) return;
		blur?.();
		setFocusRequest(moveFocus ? { id: question.id, target: moveFocus } : undefined);
		setActive(question.id);
	}

	function navigate(event: KeyboardEvent<HTMLElement>) {
		if (
			event.defaultPrevented || event.nativeEvent.isComposing || event.altKey
			|| event.ctrlKey
			|| event.metaKey
			|| event.shiftKey
		) {
			return;
		}
		let target = event.target;
		if (!(target instanceof HTMLElement)) return;
		let tab = target.closest('[role="tab"]');
		let choice = target instanceof HTMLInputElement
				&& (target.type === "radio" || target.type === "checkbox")
			? target
			: undefined;
		if (!tab && !choice) return;

		if ((choice || tab) && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
			let panel = choice
				? target.closest('[role="tabpanel"]') ?? target.closest("fieldset")
				: document.getElementById(panelId());
			let options = panel
				? [
					...panel.querySelectorAll<HTMLInputElement>(
						'input[type="radio"], input[type="checkbox"]',
					),
				]
					.filter(input => !input.disabled)
				: [];
			if (options.length === 0) return;
			let current = choice
				? options.indexOf(choice)
				: options.findIndex(input => input.checked);
			let offset = event.key === "ArrowDown" ? 1 : -1;
			let next = current === -1
				? options[event.key === "ArrowDown" ? 0 : options.length - 1]
				: options[(current + offset + options.length) % options.length];
			event.preventDefault();
			event.stopPropagation();
			next.focus();
			if (next.type === "radio") next.click();
			return;
		}

		if (!tabs) return;

		let next: number | undefined;
		if (event.key === "ArrowRight") next = (index + 1) % questions.length;
		else if (event.key === "ArrowLeft") next = (index - 1 + questions.length) % questions.length;
		else if (event.key === "Home" && tab) next = 0;
		else if (event.key === "End" && tab) next = questions.length - 1;
		if (next === undefined) return;
		event.preventDefault();
		event.stopPropagation();
		select(next, choice ? "answer" : "tab");
	}

	let extra = count > 1 ? count - 1 : 0;
	return (
		<RequestCard
			aria-label="Neuve questionnaire"
			{...props}
			onKeyDownCapture={navigate}
			className={cn("mb-2", className)}
		>
			<RequestCardHead
				title={title}
				meta={<>Requested by {requester}{extra > 0 && `, ${extra} more pending`}</>}
				aside={syncing && <span className="shrink-0 text-xs text-muted-foreground">Syncing…</span>}
			/>

			{tabs && (
				<QuestionTabs
					questions={questions}
					index={index}
					view={view}
					presence={form.presence}
					tabId={tabId}
					panelId={panelId}
					select={select}
				/>
			)}

			<RequestCardBody bare>
				<div className="flex max-h-[min(56vh,32rem)] flex-col gap-4 overflow-y-auto p-3.5">
					{question && (
						<div
							role={tabs ? "tabpanel" : undefined}
							id={tabs ? panelId() : undefined}
							aria-labelledby={tabs ? tabId(question.id) : undefined}
						>
							<QuestionAnswer form={form} question={question} item={id} number={tabs ? index + 1 : undefined} />
						</div>
					)}
				</div>
			</RequestCardBody>

			<QuestionFooter form={form} index={index} select={select} />
		</RequestCard>
	);
}

function QuestionFooter(
	{ form, index, select }: {
		form: QuestionForm;
		index: number;
		select: (index: number) => void;
	},
) {
	let { error, validation, status, retry, submitting, disabled, submit } = form;
	let questions = form.definition.questions;
	let tabs = questions.length > 1;
	let last = index === questions.length - 1;
	return (
		<RequestAnswerFooter
			error={!!(error || validation)}
			words={error || validation || status || (tabs ? `Question ${index + 1} of ${questions.length}` : undefined)}
		>
			{form.actions}
			{error && retry && (
				<Button
					size="sm"
					variant="outline"
					onClick={retry}
				>
					Retry
				</Button>
			)}
			{tabs && index > 0 && (
				<Button
					size="sm"
					variant="outline"
					disabled={submitting}
					onClick={() => select(index - 1)}
				>
					Previous
				</Button>
			)}
			{tabs && !last
				? (
					<Button
						size="sm"
						disabled={submitting}
						onClick={() => select(index + 1)}
					>
						Next
					</Button>
				)
				: (
					<Button
						size="sm"
						disabled={disabled}
						onKeyDown={pressOnce}
						onClick={() => void submit()}
					>
						{/* As wide as its usual words, so the footer keeps its rows. */}
						<span className="grid *:[grid-area:1/1]">
							<span className={submitting ? "invisible" : undefined}>{tabs ? "Submit answers" : "Submit answer"}</span>
							{submitting && <span>Submitting…</span>}
						</span>
					</Button>
				)}
		</RequestAnswerFooter>
	);
}

function QuestionAnswer(
	{ form, question, item, number }: {
		form: QuestionForm;
		question: QuestionItem;
		item: string;
		/** Which of several it is. */
		number?: number;
	},
) {
	let { disabled, view, focus, blur, choose } = form;
	let answer = view?.[question.id];
	let presence = form.presence?.(question.id);
	return (
		<fieldset disabled={disabled} className="min-w-0">
			<legend className="min-w-0 text-sm/5.5 font-medium">
				{number !== undefined && <span className="mr-1.5 font-normal text-muted-foreground">{number}.</span>}
				{question.header}
			</legend>
			{presence && (
				<div className="mt-1 flex justify-end">
					{presence.content}
				</div>
			)}
			<p className="mt-0.5 mb-2 text-xs/4 text-pretty text-muted-foreground">
				{question.question}
			</p>
			<div className="flex flex-col gap-0.5">
				{question.options.map((option) => {
					let checked = answer?.mode === "choices" && (question.multiple
						? !!answer.options?.[option.id]
						: answer.choice === option.id);
					return (
						<label key={option.id} className={cn(OPTION, "px-1.5")}>
							<input
								type={question.multiple ? "checkbox" : "radio"}
								name={question.multiple ? undefined : `question-${item}-${question.id}`}
								checked={checked}
								onFocus={() => focus?.(question.id, "choices")}
								onBlur={blur}
								onChange={(event) => {
									event.currentTarget.focus({ preventScroll: true });
									choose(
										question.id,
										option.id,
										question.multiple,
										event.currentTarget.checked,
									);
								}}
								className={CHOICE}
							/>
							<span className="min-w-0">
								<span className="block text-sm/5.5 font-medium">{option.label}</span>
								{option.description && (
									<span className="block text-xs/4 text-muted-foreground">
										{option.description}
									</span>
								)}
							</span>
						</label>
					);
				})}
			</div>
			{form.custom?.(question)}
		</fieldset>
	);
}

function QuestionTabs({ questions, index, view, presence, tabId, panelId, select }: {
	questions: QuestionItem[];
	index: number;
	view?: QuestionDraft;
	presence?: QuestionForm["presence"];
	tabId: (id: string) => string;
	panelId: () => string;
	select: (index: number) => void;
}) {
	return (
		<RequestCardBody
			bare
			role="tablist"
			aria-label="Questions"
			className="flex min-w-0 overflow-x-auto bg-[light-dark(#f8f5ee,var(--nv-raised))]"
		>
			{questions.map((item, tab) => {
				let selected = tab === index;
				let complete = isAnswered(item, view?.[item.id]);
				let present = presence?.(item.id)?.count || 0;
				let editing = present
					? `, ${present} ${present === 1 ? "collaborator" : "collaborators"} editing`
					: "";
				return (
					<button
						key={item.id}
						type="button"
						role="tab"
						id={tabId(item.id)}
						aria-controls={panelId()}
						aria-selected={selected}
						aria-label={`${tab + 1}. ${item.header}${complete ? ", answered" : ""}${editing}`}
						tabIndex={selected ? 0 : -1}
						data-active={selected || undefined}
						onClick={() => select(tab)}
						className="group flex h-9 min-w-28 max-w-44 shrink-0 items-center gap-1.5 border-r border-border px-2.5 text-left text-xs/4 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[active]:bg-card data-[active]:font-medium data-[active]:text-foreground touch:h-touch -outline-offset-2"
					>
						<span
							data-complete={complete || undefined}
							className="flex size-4 shrink-0 items-center justify-center rounded-full border border-input text-2xs font-medium data-[complete]:border-primary data-[complete]:bg-primary data-[complete]:text-primary-foreground"
						>
							{tab + 1}
						</span>
						<span className="min-w-0 flex-1 truncate">{item.header}</span>
						{present > 0 && (
							<span
								aria-hidden="true"
								className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium text-muted-foreground"
							>
								{present}
							</span>
						)}
					</button>
				);
			})}
		</RequestCardBody>
	);
}
