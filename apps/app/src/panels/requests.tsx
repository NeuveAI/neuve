import { Fragment, memo, type ReactNode, type Ref, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { type ApprovalRequest, type Event, type HistoryPage, isAgent } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { Button, Code, Segmented, stepImage } from "@ace/ui";
import { IconBolt, IconChevronRightMicro, IconLock, IconPencil, IconTerminal } from "@ace/ui/icons";
import { useLocalAtom } from "@ace/ui/local-atom";
import { recordTime } from "@ace/ui/time";

import { origin } from "../address";
import { AGENT_ALIAS } from "../agent-mention";
import { Approval, ApprovalBody, CODE } from "../approval";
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
	return { text, named: asked.kind === "command", code: true };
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
		<section className="flex min-w-0 flex-col gap-1 text-xs">
			<h3 className={ended === "Failed" ? "font-medium text-destructive" : "font-medium"}>{ended}</h3>
			{kept?.text && (
				<div tabIndex={0} role="region" aria-label="Output" className="max-h-80 overflow-y-auto rounded-md">
					<Code className={CODE} source={kept.text} />
				</div>
			)}
			{kept?.images?.map((_, index) => (
				<Fragment key={index}>{stepImage(imageAddress(origin, channel, kept.chat, kept.call, index), "the step").render(400)}</Fragment>
			))}
		</section>
	);
}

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
	onShow?: (step: ShownStep) => void;
};

const Row = memo(function Row({ channel, chat, row, user, name, mayAnswer, owner, requester, away, shown, onShow }: RowProps) {
	const { request, step } = row;
	const waiting = request.state.kind === "open";
	const pressed = useRef(false);
	const settled = useRef<HTMLButtonElement>(null);
	// An answered card is replaced by its row, which takes the keyboard the card had.
	useLayoutEffect(() => {
		if (!waiting && pressed.current && document.activeElement === document.body) settled.current?.focus();
		pressed.current = false;
	}, [waiting]);
	const show = step && onShow && (
		<Button variant="outline" onClick={() => onShow({ chat, entry: step.entry, call: step.call })}>Show in chat</Button>
	);
	return (
		<li onClickCapture={() => (pressed.current = true)}>
			{waiting
				? (
					<Approval
						className="mb-0 rounded-none border-0"
						channel={channel}
						chat={chat}
						user={user}
						view={approvalView(request)}
						mayAnswer={mayAnswer}
						owner={owner}
						requester={requester}
						unavailable={away ?? null}
						aside={show}
					/>
				)
				: <Settled ref={settled} channel={channel} chat={chat} row={row} name={name} shown={shown}>{show}</Settled>}
		</li>
	);
});

/** A settled request: what was asked, who answered and when, opening to all of it and what its step printed. */
function Settled({ channel, chat, row: { request, step }, name, shown, children, ref }: Pick<RowProps, "channel" | "chat" | "row" | "name" | "shown"> & {
	children: ReactNode;
	ref: Ref<HTMLButtonElement>;
}) {
	const [open, setOpen] = useLocalAtom(() => false);
	const { text, named, code } = line(request);
	const { answer, why, at } = answerOf(request, name, shown);
	const Icon = ICONS[request.asked.kind];
	return (
		<>
			<button
				ref={ref}
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-xs [--focus-offset:-2px] hover:bg-muted aria-expanded:bg-muted"
			>
				<Icon aria-hidden className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1">
					<span className={`block leading-5 ${code ? "font-mono" : ""} ${open ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate"}`}>{text}</span>
					<span className="flex flex-wrap gap-x-1.5 leading-4.5 text-muted-foreground">
						<span className={`font-medium ${request.state.decision === "deny" ? "text-destructive" : "text-foreground"}`}>
							{why ? `${answer}: ${why}` : answer}
						</span>
						<span>{at ?? `Asked ${recordTime(request.openedAt, shown)}`}</span>
					</span>
				</span>
				<IconChevronRightMicro aria-hidden className={`size-3 shrink-0 ${open ? "rotate-90" : ""}`} />
			</button>
			{open && <Opened request={request} named={named} name={name} />}
			{open && (step?.result !== undefined || children) && (
				<div className="flex flex-col items-start gap-2.5 pr-3 pb-3 pl-9 *:max-w-full">
					{step?.result !== undefined && <Output key={step.result} channel={channel} chat={chat} step={step} refused={unstarted(request)} />}
					{children}
				</div>
			)}
		</>
	);
}

function Opened({ request, named, name }: { request: ApprovalRequest; named: boolean; name: Name }) {
	const { answer, why, at } = answerOf(request, name);
	const { state } = request;
	const facts = [
		{ key: "Asked", value: recordTime(request.openedAt) },
		state.kind === "answered"
			? { key: state.decision === "allow" ? "Allowed" : "Denied", value: `${at}, by ${name(state.by, state.label)}` }
			: { key: answer, value: [at, why].filter(Boolean).join(", ") },
	].filter(({ value }) => value);
	return (
		<div className="flex flex-col gap-2.5 pt-2.5 pr-3 pb-2.5 pl-9">
			<ApprovalBody view={approvalView(request)} named={named} facts={facts} />
		</div>
	);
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
	return (
		<li className="flex flex-col gap-2">
			{message && (
				<p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-ui">
					<bdi className="max-w-2/5 shrink-0 truncate font-semibold">{author(message)}</bdi>
					<span className="min-w-24 flex-1 truncate">{message.deleted ? "Message deleted" : message.text}</span>
					<span className="shrink-0 text-xs text-muted-foreground">{recordTime(message.at, Date.now())}</span>
				</p>
			)}
			<ul className="divide-y divide-border overflow-hidden rounded-lg border border-edge bg-card">
				{listed.map((value) => <Row key={value.key} {...row} chat={chat} row={value} shown={message?.at} />)}
			</ul>
		</li>
	);
});

/** Every permission request in the channel, under the message that led to it. */
export function Requests({ channel, channels, user }: { channel: Listing; channels: Listing[]; user: string }) {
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
		return FILTERS.map(({ value, label, holds }) => ({ value, label: `${label} ${states.filter(holds).length}` }));
	}, [groups]);
	// The newest request is at the end, as in the chat, so the list opens there and stays there as more arrive, unless
	// a person opened a row or a card's Details and hasn't scrolled past it.
	const view = useRef<HTMLDivElement>(null);
	const atEnd = useRef(true);
	useLayoutEffect(() => {
		const list = view.current;
		if (!list || !atEnd.current) return;
		const { top } = list.getBoundingClientRect();
		const read = [...list.querySelectorAll("[aria-expanded=true], details[open]:not([data-default-open])")].some((each) => each.closest("li")!.getBoundingClientRect().bottom > top);
		if (!read) list.scrollTop = list.scrollHeight;
	}, [groups, filter]);
	// Try again goes once the list is back, and the filters take the keyboard it had.
	const tab = useRef<HTMLElement>(null);
	// Whether Try again has the keyboard, or had it when it went.
	const held = useRef(false);
	useLayoutEffect(() => {
		if (lost !== undefined) return;
		if (held.current && document.activeElement === document.body) {
			tab.current?.querySelector<HTMLElement>("[role=radio][aria-checked=true]")?.focus();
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
		<section ref={tab} className="flex h-full min-h-0 flex-col bg-background">
			<div
				className="shrink-0 overflow-x-auto scroll-px-4 border-b border-border px-4 py-2 whitespace-nowrap"
				// WebKit leaves a filter that takes the keyboard where it is when only part of it is out of view.
				onFocus={({ target }) => target.scrollIntoView({ block: "nearest", inline: "nearest" })}
			>
				<Segmented
					aria-label="Permission requests"
					className="tabular-nums"
					value={filter}
					options={options}
					onValueChange={(value) => {
						atEnd.current = true;
						setFilter(value);
					}}
				/>
			</div>
			{retry && (
				<div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2 text-xs">
					<p className="min-w-0 [overflow-wrap:anywhere]">{lost}</p>
					{retry}
				</div>
			)}
			{groups.length === 0 ? <Note>No permission requests yet</Note> : (
				<div
					ref={view}
					className="min-h-0 flex-1 overflow-y-auto"
					onScroll={({ currentTarget }) => {
						const { scrollHeight, scrollTop, clientHeight } = currentTarget;
						atEnd.current = scrollHeight - scrollTop - clientHeight < 1;
						// At the end the list follows by itself, and Chrome's own anchoring would move an open row when more arrives.
						currentTarget.style.overflowAnchor = atEnd.current ? "none" : "";
					}}
				>
					<ul className="flex flex-col gap-5 p-4">
						{groups.map((group) => (
							<Group
								key={group.key}
								group={group}
								filter={filter}
								author={author}
								channel={channel.id}
								user={user}
								name={name}
								// Not before the channel has said whether it is shared, as its chat shows no card before then.
								mayAnswer={channel.owner === user || (shared ?? info !== undefined)}
								owner={people[channel.owner] || unnamed(channel.owner)}
								requester={requester(group.chat)}
								away={away}
								onShow={show}
							/>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
