import { Fragment, memo, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { type ApprovalRequest, type Event, type HistoryPage, isAgent } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { Button, Segmented, stepImage } from "@ace/ui";
import { IconBolt, IconChevronRight, IconLock, IconPencil, IconTerminal } from "@ace/ui/icons";
import { useLocalAtom } from "@ace/ui/local-atom";
import { recordTime, wholeTime } from "@ace/ui/time";

import { origin } from "../address";
import { AGENT_ALIAS } from "../agent-mention";
import { AnswerButtons, ApprovalBody, useAnswer } from "../approval";
import { answerOf, approvalView, type Name, subject, unstarted } from "../approval-card";
import { agentAuthor, agentAuthors, agentName } from "../build-card";
import { away as awayFrom, type RequestGroup, type RequestMessage, type RequestRow, type RequestStep, retryRequests, useRequestGroups, useRequestsLost } from "../channel-requests";
import { type ShownStep, useDetail } from "../details";
import { host } from "../host";
import { unnamed } from "../hosted";
import { authorName, imageAddress, sources, statusOf } from "../timeline";
import { Note } from "./note";

type State = ApprovalRequest["state"];
type Filter = "all" | "allowed" | "denied" | "unanswered";

/** What each filter lists. A request still open has no answer to list it by, so only All holds it. */
const FILTERS: { value: Filter; label: string; holds: (state: State) => boolean }[] = [
	{ value: "all", label: "All", holds: () => true },
	{ value: "allowed", label: "Allowed", holds: (state) => state.decision === "allow" },
	{ value: "denied", label: "Denied", holds: (state) => state.decision === "deny" },
	{ value: "unanswered", label: "Not answered", holds: (state) => state.kind === "closed" },
];

const ICONS = {
	command: IconTerminal,
	"file-change": IconPencil,
	"wider-access": IconLock,
	"server-prompt": IconBolt,
	unrecognised: IconBolt,
} as const;

/** What a row asks for in one line, and whether that line is all of its command or message. */
function line(request: ApprovalRequest): { text: string; named: boolean; code: boolean } {
	const text = subject(request);
	const { asked } = request;
	if (!text) return { text: approvalView(request).title, named: false, code: false };
	if (asked.kind === "server-prompt") return { text: `${approvalView(request).title}: ${text}`, named: true, code: false };
	return { text, named: asked.kind === "command", code: asked.kind === "command" };
}

type Result = Extract<Event, { kind: "result" }>;

/** How a step ended, in the words its row in the chat has; none where its request's own answer says that nothing ran. */
function ending(result: Result, refused: boolean): string | undefined {
	const unrun = result.unrun || (refused && result.error);
	const status = statusOf({ result, unrun }, false);
	if (unrun) return status === "stopped" || !refused ? "Not run" : undefined;
	return status === "stopped" ? "Stopped" : status === "error" ? "Failed" : "Output";
}

/**
 * What the step gave, read from the channel when its row opens. Only its result says how it ended. `refused` is
 * whether its request kept it from starting; the error it has then is a note to the agent, so it isn't shown.
 */
function Output({ channel, chat, step, refused }: { channel: string; chat: number; step: RequestStep; refused: boolean }) {
	const [result, setResult] = useLocalAtom<Result | undefined>(() => undefined);
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	useLayoutEffect(() => {
		if (step.result === undefined) return;
		let shown = true;
		host.channel<HistoryPage>(channel, { op: "history", chat, through: step.result, turns: 1 }).then(
			({ events }) => {
				const found = events.find((event) => event.kind === "result" && event.call === step.call);
				if (shown && found?.kind === "result") setResult(found);
			},
			(cause: Error) => shown && setError(cause.message),
		);
		return () => void (shown = false);
	}, [channel, chat, step.result, step.call]);
	if (error) return <p role="alert" className="text-xs text-destructive">{error}</p>;
	const ended = result && ending(result, refused);
	const kept = refused && result?.error ? undefined : result;
	if (!ended || (ended === "Output" && !kept?.text && !kept?.images?.length)) return null;
	return (
		<section className="flex w-full min-w-0 flex-col gap-1 text-xs/4.5">
			<h3 className={ended === "Failed" ? "font-medium text-destructive" : "font-medium"}>{ended}</h3>
			{kept?.text && (
				<div tabIndex={0} role="region" aria-label="Output" className="max-h-80 overflow-y-auto rounded-md border border-border bg-card px-2.5 py-2">
					<pre className="font-mono text-xs/4.5 whitespace-pre-wrap [overflow-wrap:anywhere]">{kept.text}</pre>
				</div>
			)}
			{kept?.images?.map((_, index) => (
				<Fragment key={index}>{stepImage(imageAddress(origin, channel, kept.chat, kept.call, index), "the step").render(400)}</Fragment>
			))}
		</section>
	);
}

const showIn = (beside: boolean) => beside ? "Show in work log" : "Show in chat";

type RowProps = {
	channel: string;
	chat: number;
	row: RequestRow;
	user: string;
	name: Name;
	mayAnswer: boolean;
	owner: string;
	requester?: string;
	/** Why no answer can be sent now. */
	away?: string;
	/** A time whose day the row's group already shows. */
	shown?: number;
	/** Whether the Work log shows the chat, and not the Chat tab. */
	beside: boolean;
	onShow?: (step: ShownStep) => void;
};

/**
 * A request: what was asked, who answered and when, opening to all of it, to what its step printed, and to
 * Deny and Allow while it waits. One that waits starts open, and closes once it is answered.
 */
const Row = memo(function Row({ channel, chat, row: { request, step }, user, name, mayAnswer, owner, requester, away, shown, beside, onShow }: RowProps) {
	const waiting = request.state.kind === "open";
	const [chosen, setChosen] = useLocalAtom<boolean | undefined>(() => undefined);
	const open = chosen ?? waiting;
	const pressed = useRef(false);
	const head = useRef<HTMLButtonElement>(null);
	// Deny and Allow go once one is pressed, and their row takes the keyboard.
	useLayoutEffect(() => {
		if (!waiting && pressed.current && document.activeElement === document.body) head.current?.focus();
		pressed.current = false;
	}, [waiting]);
	const { text, named, code } = line(request);
	const { answer, why, at } = answerOf(request, name, shown);
	const Icon = ICONS[request.asked.kind];
	const show = step && onShow && (
		<Button variant="secondary" size="sm" onClick={() => onShow({ chat, entry: step.entry, call: step.call })}>{showIn(beside)}</Button>
	);
	return (
		<li onClickCapture={() => (pressed.current = true)}>
			<button
				ref={head}
				type="button"
				aria-expanded={open}
				data-default-open={(open && chosen === undefined) || undefined}
				onClick={() => setChosen(!open)}
				className="grid min-h-10 w-full grid-cols-[14px_minmax(0,1fr)_12px] items-start gap-x-2.5 gap-y-0.5 px-3 py-2.5 text-left text-ui [--focus-offset:-3px] hover:bg-(--nv-expand) touch:min-h-touch @min-[680px]/requests:grid-cols-[14px_minmax(0,1fr)_auto_12px]"
			>
				<Icon aria-hidden className="mt-[3px] size-3.5" />
				<span className={`[overflow-wrap:anywhere] ${code ? "font-mono text-diff" : ""} ${open ? "whitespace-pre-wrap" : "line-clamp-3"}`}>{text}</span>
				<span className="col-start-2 row-start-2 flex flex-wrap gap-x-2 text-xs/5 @min-[680px]/requests:col-start-3 @min-[680px]/requests:row-start-1">
					<span className={`font-medium ${waiting ? "text-person" : request.state.decision === "deny" ? "text-destructive" : ""}`}>
						{why ? `${answer}: ${why}` : answer}
					</span>
					<span className="tabular-nums">{at ?? `Asked ${recordTime(request.openedAt, shown)}`}</span>
				</span>
				<IconChevronRight aria-hidden className={`col-start-3 row-start-1 mt-1 size-3 transition-transform duration-200 motion-reduce:transition-none @min-[680px]/requests:col-start-4 ${open ? "rotate-90" : ""}`} />
			</button>
			{open && (
				<div className="flex flex-col items-start gap-2.5 pr-3 pb-3 pl-9 *:max-w-full">
					<div className="flex w-full flex-col gap-2">
						<ApprovalBody view={approvalView(request)} named={named} facts={facts(request, name, waiting ? requester : undefined)} />
					</div>
					{step?.result !== undefined && <Output key={step.result} channel={channel} chat={chat} step={step} refused={unstarted(request)} />}
					{waiting
						? <Answer channel={channel} chat={chat} request={request} user={user} mayAnswer={mayAnswer} owner={owner} away={away}>{show}</Answer>
						: show}
				</div>
			)}
		</li>
	);
});

/** The foot of a request that waits: the way to its step, and Deny and Allow, or whom it waits for. */
function Answer({ channel, chat, request, user, mayAnswer, owner, away, children }: Pick<RowProps, "channel" | "chat" | "user" | "mayAnswer" | "owner" | "away"> & {
	request: ApprovalRequest;
	children: ReactNode;
}) {
	const { error, ...answer } = useAnswer(channel, chat, user, request.requestId);
	return (
		<div className="flex w-full flex-wrap items-center gap-2">
			{children}
			{mayAnswer
				? <div className="ml-auto flex gap-2"><AnswerButtons {...answer} view={approvalView(request)} unavailable={away ?? null} size="sm" /></div>
				: <p className="text-xs">Waiting for {owner} to answer</p>}
			{error && <p role="alert" className="w-full text-xs text-destructive [overflow-wrap:anywhere]">{error}</p>}
		</div>
	);
}

/** Who asked for a request and when, and what became of it. */
function facts(request: ApprovalRequest, name: Name, requester?: string) {
	const { answer, why } = answerOf(request, name);
	const { state } = request;
	const at = state.kind === "open" || state.at === undefined ? undefined : wholeTime(state.at);
	return [
		{ key: "Asked", value: `${wholeTime(request.openedAt)}${requester === undefined ? "" : ` by ${requester}`}` },
		state.kind === "answered"
			? { key: state.decision === "allow" ? "Allowed" : "Denied", value: `${at} by ${name(state.by, state.label)}` }
			: { key: answer, value: [at, why].filter(Boolean).join(", ") },
	].filter(({ value }) => value);
}

type GroupProps = Omit<RowProps, "row" | "chat" | "shown"> & {
	group: RequestGroup;
	filter: Filter;
	author: (message: RequestMessage) => string;
};

const Group = memo(function Group({ group: { chat, message, rows }, filter, author, ...row }: GroupProps) {
	const { holds } = FILTERS.find(({ value }) => value === filter)!;
	const listed = rows.filter(({ request }) => holds(request.state));
	if (!listed.length) return null;
	// The Work log leaves messages out, so there the heading leads to the first step its message led to.
	const step = row.beside ? listed.find(({ step }) => step)?.step : undefined;
	return (
		<li className="flex flex-col gap-1">
			{message && (
				<button
					type="button"
					title={showIn(row.beside)}
					className="-mx-2 flex min-h-8 min-w-0 flex-wrap items-baseline gap-x-2 rounded-md px-2 py-1.5 text-left text-ui transition-colors hover:bg-muted touch:min-h-touch"
					onClick={() => row.onShow?.({ chat, entry: step?.entry ?? message.entry, call: step?.call ?? `e${message.entry}` })}
				>
					<bdi className="max-w-full shrink-0 truncate font-semibold">{author(message)}</bdi>
					<span className="min-w-24 flex-1 truncate">{message.deleted ? "Message deleted" : message.text}</span>
					<span className="shrink-0 text-xs/5 tabular-nums">{recordTime(message.at, Date.now())}</span>
				</button>
			)}
			<ul className="divide-y divide-border overflow-hidden rounded-[12px] border border-edge bg-card">
				{listed.map((value) => <Row key={value.key} {...row} chat={chat} row={value} shown={message?.at} />)}
			</ul>
		</li>
	);
});

/** Every permission request in the channel, under the message that led to it. `chat` is the one in the Chat tab; the Work log shows any other. */
export function Requests({ channel, channels, chat, user }: { channel: Listing; channels: Listing[]; chat: number; user: string }) {
	const groups = useRequestGroups(channel.id);
	const gone = awayFrom(channel);
	const { lost, asking } = useRequestsLost(channel.id);
	const away = gone ?? lost;
	const people = useSyncExternalStore(host.subscribe, () => host.people);
	const shared = useDetail(channel.id, "shared");
	const show = useDetail(channel.id, "step");
	const builds = useDetail(channel.id, "builds");
	const info = useDetail(channel.id, "info");
	const [filter, setFilter] = useLocalAtom<Filter>(() => "all");
	const agents = useMemo(() => agentAuthors(builds?.list ?? []), [builds]);
	const senders = useMemo(() => sources(channels, channel.host), [channels, channel.host]);
	const name = useCallback<Name>(
		(author, label) => author === user ? "you" : people[author] || label || unnamed(author),
		[people, user],
	);
	const author = useCallback(
		({ author, label, system }: RequestMessage) =>
			system || (isAgent(author) && !agents.has(author) && !senders.has(author))
				? AGENT_ALIAS.label
				: authorName(author, label ? { [author]: label, ...people } : people, senders, agents),
		[agents, senders, people],
	);
	const requester = (chat: number) => {
		const agent = agents.get(agentAuthor(chat));
		if (agent) return agentName(agent, [...agents.values()]);
		return info?.chats.find((value) => value.id === chat)?.parent === undefined ? undefined : "Subagent";
	};
	const options = useMemo(() => {
		const states = (groups ?? []).flatMap(({ rows }) => rows.map(({ request }) => request.state));
		return FILTERS.map(({ value, label, holds }) => ({ value, label, count: states.filter(holds).length }))
			.filter(({ value, count }) => value === "all" || count);
	}, [groups]);
	// A filter goes with the last request it lists.
	const listed = options.some(({ value }) => value === filter) ? filter : "all";
	const narrows = options.some(({ count }) => count < options[0]!.count);
	// The newest request is at the end, as in the chat, so the list opens there and stays there as more arrive, unless
	// a person opened a row or a card's Details and hasn't scrolled past it.
	const view = useRef<HTMLDivElement>(null);
	const atEnd = useRef(true);
	// The filters push the list down as they come and let it up as they go, so it scrolls as far, which leaves what is read in
	// place. The clean-up runs while they are still there: the browser has not shortened the scroll by itself, and they still
	// have the keyboard, which goes to the tab's panel.
	const filters = useCallback((row: HTMLDivElement) => {
		if (view.current) view.current.scrollTop += row.offsetHeight;
		return () => {
			if (view.current) view.current.scrollTop -= row.offsetHeight;
			if (row.contains(document.activeElement)) row.closest<HTMLElement>("[role=tabpanel]")?.focus();
		};
	}, []);
	useLayoutEffect(() => {
		const list = view.current;
		if (!list || !atEnd.current) return;
		const { top } = list.getBoundingClientRect();
		const read = [...list.querySelectorAll("[aria-expanded=true]:not([data-default-open]), details[open]:not([data-default-open])")].some((each) => each.closest("li")!.getBoundingClientRect().bottom > top);
		if (!read) list.scrollTop = list.scrollHeight;
	}, [groups, listed]);
	// Try again goes once the list is back, and the filters, or the tab's panel where there are none, take the keyboard it had.
	const tab = useRef<HTMLElement>(null);
	// Whether Try again has the keyboard, or had it when it went.
	const held = useRef(false);
	useLayoutEffect(() => {
		if (lost !== undefined) return;
		if (held.current && document.activeElement === document.body) {
			(tab.current?.querySelector<HTMLElement>("[role=radio][aria-checked=true]") ?? tab.current?.closest<HTMLElement>("[role=tabpanel]"))?.focus();
		}
		held.current = false;
	}, [lost]);
	const retry = !gone && lost !== undefined && (
		<Button
			variant="outline"
			className="shrink-0"
			disabled={asking}
			focusableWhenDisabled
			onFocus={() => void (held.current = true)}
			onBlur={(event) => void (held.current = !event.currentTarget.isConnected)}
			onClick={() => retryRequests(channel.id)}
		>
			{asking ? "Trying again…" : "Try again"}
		</Button>
	);
	if (!groups) {
		return (
			<Note>
				{retry ? <div role="alert" className="grid justify-items-center gap-3 text-foreground"><p className="[overflow-wrap:anywhere]">{lost}</p>{retry}</div> : away}
			</Note>
		);
	}
	return (
		<section ref={tab} aria-label="Permission requests" className="@container/requests flex h-full min-h-0 flex-col bg-background">
			{narrows && <div
				ref={filters}
				className="shrink-0 overflow-x-auto scroll-px-4 px-4 pt-3 pb-2 whitespace-nowrap [scrollbar-width:none]"
				// WebKit leaves a filter that takes the keyboard where it is when only part of it is out of view.
				onFocus={({ target }) => target.scrollIntoView({ block: "nearest", inline: "nearest" })}
			>
				<Segmented
					aria-label="Permission requests"
					className="flex-nowrap"
					value={listed}
					options={options}
					onValueChange={(value) => {
						atEnd.current = true;
						setFilter(value);
					}}
				/>
			</div>}
			{retry && (
				<div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2 text-xs">
					<p className="min-w-0 [overflow-wrap:anywhere]">{lost}</p>
					{retry}
				</div>
			)}
			{groups.length === 0 ? <p className="px-4 pt-7 text-center text-sm">No permission requests yet</p> : (
				<div
					ref={view}
					className="min-h-0 flex-1 overflow-y-auto"
					onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
						atEnd.current = scrollHeight - scrollTop - clientHeight < 1;
					}}
				>
					<ul className="flex flex-col gap-5 px-4 pt-1 pb-6">
						{groups.map((group) => (
							<Group
								key={group.key}
								group={group}
								filter={listed}
								author={author}
								channel={channel.id}
								user={user}
								name={name}
								// Not before the channel has said whether it is shared, as its chat shows no card before then.
								mayAnswer={channel.owner === user || (shared ?? info !== undefined)}
								owner={people[channel.owner] || unnamed(channel.owner)}
								requester={requester(group.chat)}
								away={away}
								beside={group.chat !== chat}
								onShow={show}
							/>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
