import { atom, useAtom } from "jotai";
import { memo, useEffect, useMemo } from "react";

import type { PlanComment, PlanCommentsSent, Request } from "@ace/channel/protocol";
import type { Listing, People } from "@ace/host/protocol";
import { NOT_ALLOWED_TO_APPROVE, type PlanCommentActions, type PlanSelection, PlanView } from "@ace/ui";

import { useAgentAvatar } from "../agent-avatar";
import { usePlanReturn } from "../composer-mode";
import { useDetail } from "../details";
import { host } from "../host";
import { peopleFact, statusFact, useHostFact } from "../host-facts";
import { unnamed } from "../hosted";
import { planView } from "../plan-card";
import { planCommentViews } from "../plan-comments";
import { chatNames } from "../timeline";

type Props = { channel: Listing; chat: number; user: string; plan?: string };

/** A plan's text as the host read it, for the plan and the listed version it was asked for. */
type Loaded = { plan: string; listed: string; hash?: string; text?: string; error?: string };

/** The last send of the person's comments. */
type Send =
	| { at: "rest" }
	| { at: "sending" }
	// The channel's answer can come before its comments event shows the outcome. Until then the
	// words still look unsent and must not be offered again. `before` is how they looked when sent,
	// and `held` is why the channel kept some replies back.
	| { at: "answered"; submission: number; ids: string[]; before: string; held?: string }
	| { at: "refused"; error: string };

/** The person's approval of the plan, until the plan itself shows it. */
type Approval = { at: "rest" } | { at: "approving" } | { at: "refused"; error: string };

/** One open tab's own state: each tab makes its own, and it goes when the tab closes. */
const tabState = () => ({
	loaded: atom<Loaded | undefined>(undefined),
	send: atom<Send>({ at: "rest" }),
	approval: atom<Approval>({ at: "rest" }),
});

const NEWER = "The plan changed; its new version is loading";

/**
 * The chat's plan, at `plan` or its newest, read through the channel since its file is the host's.
 * It draws for what it reads and is given, not each time the channel around it draws.
 */
export const Plan = memo(function Plan(props: Props) {
	const items = useDetail(props.channel.id, "items");
	const people = useHostFact(peopleFact);
	// The transcript changes with every word an agent writes, and the names in it almost never. The
	// same names stay the same object, so only a changed name draws the plan.
	const named = JSON.stringify(chatNames(items ?? [], people));
	const names = useMemo(() => JSON.parse(named) as People, [named]);
	return <NamedPlan {...props} names={names} />;
});

/** The plan, with `names` for what to call each person in its chat. */
const NamedPlan = memo(function NamedPlan({ channel, chat, user, plan, names }: Props & { names: People }) {
	const plans = useDetail(channel.id, "plans");
	const planComments = useDetail(channel.id, "planComments");
	const shared = useDetail(channel.id, "shared");
	const builds = useDetail(channel.id, "builds");
	const agentAvatar = useAgentAvatar();
	const tab = useMemo(tabState, []);
	const [loaded, setLoaded] = useAtom(tab.loaded);
	const [sent, setSent] = useAtom(tab.send);
	const [approval, setApproval] = useAtom(tab.approval);
	const list = plans?.chat === chat ? plans.list : undefined;
	// The channel shows one chat's plans; a tab saved for another chat's plan cannot read it here.
	const elsewhere = !!plans && plans.chat !== chat;
	const shown = plan ? list?.find((value) => value.id === plan) : list?.at(-1);
	const returnFromPlan = usePlanReturn(channel.id, chat);

	const status = useHostFact(statusFact);
	const id = shown?.id;
	const listed = shown?.hash;
	// Read again once the host is back; a dropped connection isn't the plan's failure.
	useEffect(() => {
		if (!id || !listed || status !== "open") return;
		let live = true;
		setApproval((last) => last.at === "refused" ? { at: "rest" } : last);
		host.channel<{ hash: string; text: string }>(channel.id, { op: "plan", chat, plan: id }).then(
			(value) => live && setLoaded({ plan: id, listed, hash: value.hash, text: value.text }),
			(cause: Error) =>
				live && host.status === "open" && setLoaded({ plan: id, listed, error: cause.message }),
		);
		return () => void (live = false);
	}, [channel.id, chat, id, listed, status, setApproval, setLoaded]);

	if (elsewhere) return <Note>This plan belongs to another chat.</Note>;
	if (!list) return <Note>Loading the plan…</Note>;
	if (!shown) return <Note>{plan ? "This plan is no longer in the chat." : undefined}</Note>;

	const current = loaded?.plan === shown.id && loaded.listed === shown.hash ? loaded : undefined;
	// While a revision loads, the version read before stays in the pane, so the pane keeps its place.
	const stale = !current && loaded?.plan === shown.id ? loaded : undefined;
	const view = planView(shown, (author) => author === user ? "you" : names[author] || unnamed(author), {
		builds: builds?.list.filter((build) => build.chat === chat) ?? [],
		channel,
		user,
		shared,
	});
	const mayApprove = channel.owner === user || shared !== false;
	const blocked = !mayApprove
		? NOT_ALLOWED_TO_APPROVE
		: stale || (current?.hash && current.hash !== shown.hash)
		? NEWER
		: undefined;

	async function approve() {
		if (!current?.hash) return;
		// Only an approval ends the composer's Plan session; a start may come while a revision is planned.
		const returned = view.startable ? undefined : returnFromPlan();
		setApproval({ at: "approving" });
		try {
			await host.channel(channel.id, { op: "plan-approve", chat, author: user, plan: shown!.id, hash: current.hash });
			setApproval({ at: "rest" });
			returned?.();
		} catch (cause) {
			setApproval({ at: "refused", error: (cause as Error).message });
		}
	}

	// Commenting asks the chat's agent, so it needs what approving needs, on the version read.
	const { send: sendKept, ...actions } = planCommentRequests(
		channel.id,
		chat,
		user,
		shown.id,
		current?.hash === shown.hash ? current.hash : undefined,
	);
	const comments = planComments?.chat === chat ? planComments.list : [];
	const replaced = shown.state === "replaced";
	const sends = planComments?.chat === chat ? planComments.sends ?? [] : [];
	// The event showed this send's submission, or changed one of the comments it carried.
	const waiting = sent.at === "answered" &&
		!sends.includes(sent.submission) && carried(comments, sent.ids) === sent.before;

	async function send() {
		setSent({ at: "sending" });
		// The comments as the person saw them when sending; the answer may come after the event.
		const shownComments = comments;
		try {
			const { submission, comments: ids, keptReplies } = await sendKept();
			setSent({ at: "answered", submission, ids, before: carried(shownComments, ids), held: keptReplies?.reason });
		} catch (cause) {
			setSent({ at: "refused", error: (cause as Error).message });
		}
	}

	return (
		<PlanView
			plan={view}
			text={(current ?? stale)?.text}
			error={current?.error}
			approve={shown.state === "draft" || view.startable
				? { onApprove: () => void approve(), approving: approval.at === "approving", blocked, error: approval.at === "refused" ? approval.error : undefined }
				: undefined}
			comments={{
				list: planCommentViews(comments, shown.id, user, (author) => names[author] || unnamed(author)),
				agentAvatar,
				...(mayApprove && !replaced ? actions : {}),
			}}
			send={mayApprove && !replaced
				? {
					onSend: () => void send(),
					sending: sent.at === "sending" || waiting,
					error: sent.at === "refused" ? sent.error : undefined,
					note: sent.at === "answered" ? sent.held : undefined,
				}
				: undefined}
		/>
	);
});

/** The comments a send carried, as the channel last showed them. */
function carried(comments: PlanComment[], ids: string[]) {
	return JSON.stringify(comments.filter((comment) => ids.includes(comment.id)));
}

function Note({ children }: { children?: string }) {
	return (
		<section className="grid h-full min-h-0 place-items-center bg-background px-4 text-center text-sm text-muted-foreground">
			{children}
		</section>
	);
}

/**
 * The channel requests behind the Plan tab's comments. Nothing is shown from their answers: the
 * tab draws what the channel's plan-comments event says.
 */
function planCommentRequests(
	channel: string,
	chat: number,
	author: string,
	plan: string,
	hash: string | undefined,
): Pick<PlanCommentActions, "keep" | "reply" | "edit" | "remove"> & { send: () => Promise<PlanCommentsSent> } {
	const ask = async (request: Request) => {
		await host.channel(channel, request);
	};
	return {
		// Only the version the person read can be commented on.
		keep: hash
			? (selection: PlanSelection, text: string) =>
				ask({ op: "plan-comment", chat, author, plan, hash, lines: selection.lines, quote: selection.quote, text })
			: undefined,
		reply: (comment, text) => ask({ op: "plan-comment-reply", chat, author, comment, text }),
		edit: (comment, reply, text) => ask({ op: "plan-comment-edit", chat, author, comment, reply, text }),
		remove: (comment, reply) => ask({ op: "plan-comment-remove", chat, author, comment, reply }),
		send: () =>
			host.channel<PlanCommentsSent>(channel, { op: "plan-comments-send", chat, author, plan, requestId: crypto.randomUUID() }),
	};
}
