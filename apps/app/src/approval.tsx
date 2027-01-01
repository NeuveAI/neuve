import { Button, Code, Diff, patchFile, RequestAnswerFooter, RequestCard, RequestCardBody, RequestCardFooter, RequestCardHead, RequestDetails } from "@ace/ui";
import { IconHand } from "@ace/ui/icons";
import { atom, createStore, type PrimitiveAtom } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import { type ComponentProps, useMemo } from "react";

import type { ApprovalCardView } from "./approval-card";
import { host } from "./host";

type Decision = "allow" | "deny";

/**
 * Sends one answer and resolves to the channel's refusal, if any. The reply is not read: the card
 * changes only when the channel's approval-requests event says so.
 */
async function answerApproval(
	channel: string,
	chat: number,
	author: string,
	requestId: string,
	decision: Decision,
): Promise<string | undefined> {
	try {
		await host.channel(channel, { op: "approval-answer", chat, author, requestId, decision });
	} catch (cause) {
		return cause instanceof Error ? cause.message : String(cause);
	}
}

const CODE =
	"rounded-md bg-code px-3 py-2 text-xs/4.5 [&_pre]:!whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]";

/** A file's diff in the app's diff view, or as diff text when the view would drop any of it. */
function Change({ patch }: { patch: string }) {
	const file = patchFile(patch);
	return file
		? <Diff patch={patch} file={file} hunkSeparators="metadata" overflow="wrap" />
		: <Code className={CODE} source={patch} language="diff" />;
}

type Fact = { key: string; value: string };

/**
 * Everything a request asks. `named` leaves out the command or message where the line above already
 * says it, and `facts` tell what became of the request, after what it asked for.
 */
export function ApprovalBody({ view, named, facts }: { view: ApprovalCardView; named?: boolean; facts?: Fact[] }) {
	return (
		<>
			{view.notes.map((note) => (
				<p key={note} className="text-xs font-medium text-warning-strong">{note}</p>
			))}
			{!named && view.code && <Code className={CODE} source={view.code.text} language={view.code.language} />}
			{view.changes.map((change, index) => (
				<div key={index} className="flex min-w-0 flex-col gap-1">
					<p className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
						<span className="text-muted-foreground">{change.kind}</span> {change.path}
					</p>
					{change.to !== undefined && (
						<p className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
							<span className="text-muted-foreground">Moved to</span> {change.to}
						</p>
					)}
					{change.patch && <Change patch={change.patch} />}
				</div>
			))}
			{view.rows.length > 0 && (
				<dl className={`grid gap-x-3 gap-y-1 text-xs/4.5 ${facts ? "grid-cols-[minmax(3.5rem,auto)_1fr]" : "grid-cols-[minmax(4.5rem,auto)_1fr]"}`}>
					{view.rows.map((row, index) => (
						<div key={index} className="contents">
							<dt className="text-muted-foreground">{row.key}</dt>
							<dd className="min-w-0 font-mono break-all whitespace-pre-wrap">{row.value}</dd>
						</div>
					))}
				</dl>
			)}
			{!named && view.text !== undefined && <p className="text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{view.text}</p>}
			{view.reason !== undefined && (
				<p className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{view.reason}</p>
			)}
			{view.note && <p className="text-xs text-muted-foreground">{view.note}</p>}
			{facts && (
				<dl className="grid grid-cols-[minmax(3.5rem,auto)_1fr] gap-x-3 gap-y-1 text-xs/4.5">
					{facts.map((fact) => (
						<div key={fact.key} className="contents">
							<dt className="text-muted-foreground">{fact.key}</dt>
							<dd className="min-w-0 [overflow-wrap:anywhere]">{fact.value}</dd>
						</div>
					))}
				</dl>
			)}
			<RequestDetails open={view.partial}>
				<Code className={CODE} source={view.details} language="json" />
			</RequestDetails>
		</>
	);
}

/** Deny and Allow for one request; one this version can't read can only be denied. */
export function AnswerButtons({ view, sending, unavailable, answer, size }: {
	view: ApprovalCardView;
	sending?: Decision;
	unavailable?: string | null;
	answer: (decision: Decision) => void;
	size?: "sm";
}) {
	const shared = { size, unavailable, disabled: !!sending, focusableWhenDisabled: true };
	return (
		<>
			<Button {...shared} variant="outline" onClick={() => answer("deny")}>{sending === "deny" ? "Denying…" : "Deny"}</Button>
			{!view.unreadable && <Button {...shared} onClick={() => answer("allow")}>{sending === "allow" ? "Allowing…" : "Allow"}</Button>}
		</>
	);
}

/**
 * One open request's card. Someone who may not answer reads that it waits for `owner`. `sending`
 * and `error` belong to this request's own answer; `requester` names a plan's agent whose request
 * shows in the chat that planned it. `unavailable` says why no answer can be sent now.
 */
export function ApprovalCard({ view, mayAnswer, owner, sending, error, answer, requester, unavailable }: {
	view: ApprovalCardView;
	mayAnswer: boolean;
	owner: string;
	sending?: Decision;
	error?: string;
	answer: (decision: Decision) => void;
	requester?: string;
	unavailable?: string | null;
}) {
	return (
		<RequestCard aria-label={view.title} className="mb-2 overflow-hidden">
			<RequestCardHead
				icon={IconHand}
				title={<span className="min-w-0 [overflow-wrap:anywhere]">{view.title}</span>}
				meta={requester === undefined ? undefined : <>Requested by {requester}</>}
			/>
			<RequestCardBody className="flex flex-col gap-2">
				<ApprovalBody view={view} />
			</RequestCardBody>
			{!mayAnswer && (
				<RequestCardFooter>
					<p className="text-xs">Waiting for {owner} to answer</p>
				</RequestCardFooter>
			)}
			{mayAnswer && (
				<RequestAnswerFooter words={error} error>
					<AnswerButtons view={view} sending={sending} unavailable={unavailable} answer={answer} />
				</RequestAnswerFooter>
			)}
		</RequestCard>
	);
}

const store = createStore();
/** `out` until the channel has replied to the answer in `sending`. */
type Answer = { sending?: Decision; out?: boolean; error?: string };
const answers = new Map<string, PrimitiveAtom<Answer>>();

/**
 * The answer this window sent to one request, or its refusal. It is forgotten once no card of the
 * request is on screen, but never while the answer is out, so a card shown again can't send another.
 */
function answerAtom(channel: string, chat: number, request: string) {
	const key = `${channel}/${chat}/${request}`;
	const known = answers.get(key);
	if (known) return known;
	const answer = atom<Answer>({});
	answer.onMount = (set) => () => set((value) => value.out ? value : {});
	answers.set(key, answer);
	return answer;
}

/**
 * Answers one request, however many cards of it are on screen: they all show the answer going out,
 * and only one goes. After a sent answer the buttons stay disabled until the channel's event
 * changes the request; a refusal, or a connection that dropped, shows its reason and lets the
 * person answer again.
 */
export function useAnswer(channel: string, chat: number, user: string, request: string) {
	const own = useMemo(() => answerAtom(channel, chat, request), [channel, chat, request]);
	const { sending, error } = useAtomValueRawSync(own, { store });
	return {
		sending,
		error,
		answer(decision: Decision) {
			if (store.get(own).sending) return;
			store.set(own, { sending: decision, out: true });
			void answerApproval(channel, chat, user, request, decision).then((error) =>
				store.set(own, error === undefined ? { sending: decision } : { error })
			);
		},
	};
}

/** One open request's card, with this window's answer to it. */
export function Approval({ channel, chat, user, ...card }: {
	channel: string;
	chat: number;
	user: string;
} & Omit<ComponentProps<typeof ApprovalCard>, "sending" | "error" | "answer">) {
	return <ApprovalCard {...card} {...useAnswer(channel, chat, user, card.view.request)} />;
}
