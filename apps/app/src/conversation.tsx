import { memo, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { MENTION } from "@ace/channel/protocol";
import {
	BuildActionsProvider,
	Button,
	CanvasOpenProvider,
	ChatStatus,
	PlanActionsProvider,
	ReviewActionsProvider,
	type ScrollViewHandle,
	Spinner,
	Timeline,
	toast,
} from "@ace/ui";
import { channelProject, type Listing } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { AgentAsks } from "./agent-asks";
import { origin } from "./address";
import { useAgentAvatar } from "./agent-avatar";
import { Announcements, finishedReply } from "./announcements";
import { Approval } from "./approval";
import { approvalView, withRequests } from "./approval-card";
import { AGENT_ALIAS, isAgentAlias } from "./agent-mention";
import { agentAuthor, agentAuthors, agentName, buildBranches, buildCards, mentionName, neuveMention, readOnly, withNotes } from "./build-card";
import { retryRequests, useRequestChats } from "./channel-requests";
import { Checks } from "./checks";
import { Composer, TeamNotice } from "./composer";
import { usePlanReturn } from "./composer-mode";
import { DeleteMessage } from "./delete-message";
import { desktop } from "./desktop";
import { EditMessage } from "./edit-message";
import { publish, useDetail } from "./details";
import { host } from "./host";
import { githubNames, githubPicture, hosted, unnamed } from "./hosted";
import { refusal } from "./lasting";
import { MessageQueue } from "./message-queue";
import { OfflineHost, useRoster } from "./onboarding";
import { present } from "./presence";
import { useFresh } from "./fresh";
import { panelCards } from "./panel-card";
import { usePanelFacts } from "./panel-state";
import { planCards } from "./plan-card";
import { commentSends, commentWords } from "./plan-comments";
import { mergePlan, readAgain, usePulls } from "./pull";
import { pendingQuestion, Question } from "./question";
import { newestReview, reviewActions, reviewTab, finishedReviews, wakeNote, withCards } from "./review-card";
import { AGENT, chatNames, credit, linkedFile, panelAuthor, sources, toEvents, withdrawal } from "./timeline";
import { transition, type TurnRetry, useTranscript } from "./transcript";
import { Usage } from "./usage";

/** The message box, which a reply still being written leaves as it is. */
const MessageBox = memo(Composer);

/**
 * An agent's chat in its section of the work log: its rows come into view below the agent's line,
 * and Tab enters them where they show. Until they are drawn the chat is as tall as the view, so
 * that the sections after it are not near yet.
 */
const LOG = "**:scroll-mt-24 [&>span]:sticky [&>span]:inset-y-24";

/** Whether `@name` can name this person: logins without a domain can, and a team's own label only as one word. */
const mentionable = (name: string) => githubNames ? !name.includes("@") : /^[\w-]+$/.test(name);

const stopped = (who: string) => `${who} isn't responding. The chat continues when it answers.`;

function retryLine(retry: TurnRetry | undefined) {
	if (retry?.state !== "scheduled" && retry?.state !== "started") return undefined;
	const cause = retry.reason === "reusable-protocol-failure" ? "The reply broke off" : "The model provider failed";
	if (retry.state === "started" || !retry.nextAt) return `${cause}. Retrying now, attempt ${retry.attempt}.`;
	const at = new Date(retry.nextAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
	return `${cause}. Retrying at ${at}, attempt ${retry.attempt}.`;
}

type Props = {
	channel: Listing;
	/** Every listed channel, to name and open the channels that message this one. */
	channels: Listing[];
	chat: number;
	user: string;
	/** Others' messages after `since` and up to `until` arrived while this person was away. */
	unread?: { since?: number; until?: number };
	draft?: string;
	onDraftLoaded: () => void;
	onProviders?: () => void;
	onOpen: (channel: Listing) => void;
	/** Called once the chat loads and whenever its agent may have changed files since. */
	onWork?: () => void;
	/**
	 * Where a chat is shown other than as the channel's own, which leaves the details to that one. On
	 * the work log a chat is only read, and holds what its agent did and wrote, or its `steps` alone
	 * where the chat shows in full elsewhere; the agent thread is written in, and its agents answer
	 * only messages that mention them.
	 */
	beside?: "log" | "steps" | "thread";
	/** Whether the chat is watched. One that no longer is stays as it was, and one never watched is waited for. */
	watched?: boolean;
};

/** Stops the agent working in chat `chat`. */
export function StopAgent({ channel, chat, user, mayAsk }: { channel: string; chat: number; user: string; mayAsk: boolean }) {
	return (
		<Button
			variant="outline"
			disabled={!mayAsk}
			onClick={() =>
				void host.channel(channel, { op: "stop", chat, author: user }).catch(
					(error: Error) => toast.error("Could not stop the agent", { description: error.message }),
				)}
		>
			Stop
		</Button>
	);
}

/** One chat's timeline and composer over its transcript; the content of a Chat tab. */
export const Conversation = memo(function Conversation(
	{
		channel,
		channels,
		chat: id,
		user,
		unread,
		draft,
		onDraftLoaded,
		onProviders,
		onOpen,
		onWork,
		beside,
		watched = true,
	}: Props,
) {
	const thread = beside === "thread";
	const log = beside === "log" || beside === "steps";
	const offline = channel.state === "offline";
	const placement = channel.hosted || channel.host;
	const changing = transition(channel);
	// The service refuses a computing channel, so the chat is watched again only once that ends.
	const transcript = useTranscript(
		channel.id,
		id,
		offline,
		channel.moving ? `${placement} → ${channel.moving}` : placement,
		watched && !channel.computing,
		!beside,
	);
	// The watch retries once the host is back or the move or compute transition ends, so its error
	// until then is not the user's to retry.
	const failed = !offline && !changing && transcript.error;
	const chat = transcript.info?.chats.find((value) => value.id === id);
	const diff = useDetail(channel.id, "diff");
	const openPlan = useDetail(channel.id, "plan");
	const openWork = useDetail(channel.id, "work");
	const openCanvas = useDetail(channel.id, "canvas");
	const sought = useDetail(channel.id, "target");
	const target = sought?.chat === id && sought.beside === !!beside ? sought : undefined;
	// A chat drawn as it was left is replaced once its watch has caught up, and what was loaded into it goes too.
	const { live, left, before, more } = transcript;
	useEffect(() => {
		if (target && live && !left && before !== undefined && target.entry < before) more();
	}, [target, live, left, before]);
	// The step stays outlined until the person's next press or key, or a scroll in the chat, which still does what it does.
	useEffect(() => {
		if (!target) return;
		const listening = new AbortController();
		for (const type of ["pointerdown", "keydown"]) {
			addEventListener(type, () => publish(channel.id, { target: null }), { capture: true, signal: listening.signal });
		}
		return () => listening.abort();
	}, [target, channel.id]);
	// Once live, the chat's own builds are used, so the ones it publishes need not draw it again.
	const known = useDetail(transcript.live ? "" : channel.id, "builds");
	// The work log shows only agents' chats; elsewhere the channel's last known builds say so while
	// this chat's own watch loads.
	const locked = log || readOnly(id, chat, transcript.live ? transcript.builds : known?.list ?? []);
	const model = chat?.model || channel.model;
	const people = useSyncExternalStore(host.subscribe, () => host.people);
	const names = useMemo(() => chatNames(transcript.items, people), [transcript.items, people]);
	// This app's own host, or the peer host relaying this channel to it, stopped answering.
	const stalled = useSyncExternalStore(host.subscribe, () => host.stalled);
	const notice = stalled
		? stopped(desktop ? "Neuve Helper" : hosted ? location.host : "Your host")
		: channel.stalled
		? stopped(channel.host)
		: channel.state === "archived"
			&& (channel.owner === user
				? "Archived. Unarchive it from the sidebar to send messages."
				: "Archived. Only its owner can unarchive it.");
	const waiting = stalled
		? `Waiting for ${desktop ? "Neuve Helper" : hosted ? location.host : "your host"}`
		: channel.stalled
		? `Waiting for ${channel.host}`
		: channel.state === "dormant"
		? "Starting channel"
		: "Sending";
	const retrying = retryLine(transcript.turnRetry);
	const status = transcript.live && (notice || changing || (transcript.restarting ? "Channel is restarting…" : retrying));
	const question = pendingQuestion(transcript);
	const last = transcript.items.at(-1);
	const failure = !transcript.busy && last?.kind === "reply" ? last.error : undefined;
	const senders = useMemo(() => sources(channels, channel.host), [channels, channel.host]);
	// Neuve review cards sit in the timeline under the turn whose start call made them.
	const { reviews, main } = transcript;
	const shown = useMemo(() => ({ newest: newestReview(reviews), finished: finishedReviews(main, reviews) }), [reviews, main]);
	const connected = !offline && !stalled && !channel.stalled;
	const mayAsk = channel.owner === user || transcript.shared !== false;
	// The builds this chat planned: whether its plans started, their cards' pull requests, and what their agents wait on.
	const started = useMemo(() => transcript.builds.filter((build) => build.chat === id), [transcript.builds, id]);
	const plans = useMemo(
		() =>
			planCards(
				transcript.plans,
				(author) => author === user ? "you" : names[author] || unnamed(author),
				{ builds: started, channel, user, shared: transcript.shared },
			),
		[transcript.plans, user, names, started, channel, transcript.shared],
	);
	const planned = transcript.plans.length > 0;
	const agents = useMemo(() => agentAuthors(transcript.builds), [transcript.builds]);
	const planners = useMemo(
		() => thread ? new Set(transcript.builds.map((build) => agentAuthor(build.chat))) : undefined,
		[thread, transcript.builds],
	);
	const own = useMemo(() => {
		const agent = agents.get(agentAuthor(id)) ?? chat?.build;
		return agent && { author: agentAuthor(id), agent };
	}, [agents, chat?.build, id]);
	const pulls = usePulls(buildBranches(started, channel.repo));
	// The worker opens, readies and merges a plan's pull request when its agents' runs end or its
	// review finishes, so each of those build changes asks the host to read the branch again.
	const moved = started.map((build) =>
		[build.branch, build.agents.map((agent) => agent.state).join(), build.review?.phase, build.review?.head, build.merged?.at].join(" ")
	).join("\n");
	useEffect(() => {
		if (!channel.repo) return;
		for (const [repo, branch] of buildBranches(started, channel.repo)) readAgain(repo, branch);
		// `moved` is the part of `started` that can change a pull request.
	}, [moved, channel.repo]);
	const builds = useMemo(
		() => buildCards(started, id, (author) => author === user ? "you" : names[author] || unnamed(author), pulls, plans),
		[started, id, user, names, pulls, plans],
	);
	const asking = useMemo(
		() =>
			started.flatMap((build) =>
				build.merged ? [] : build.agents.flatMap((agent) =>
					agent.state === "waiting" ? [{ chat: agent.chat, name: agentName(agent, build.agents) }] : []
				)
			),
		[started],
	);
	const approvals = useMemo(
		() => transcript.approvals.flatMap((request) => request.state.kind === "open" ? [approvalView(request)] : []),
		[transcript.approvals],
	);
	// The work log leaves out what others wrote, which is read in the chat or the agent thread it was written in.
	const told = useMemo(
		() =>
			!log ? transcript.items : transcript.items.filter((item) =>
				beside === "steps" ? item.kind === "reply" && item.tools.length : item.kind !== "message" || wakeNote(item)
			),
		[log, beside, transcript.items],
	);
	const count = useRef(0);
	useEffect(() => {
		// A page that holds none of its work shows nothing, so nothing would ask for the one before.
		if (log && transcript.older && told.length === count.current) transcript.more();
		count.current = told.length;
	}, [transcript.before]);
	const running = log && transcript.busy ? transcript.turn : undefined;
	const drawn = useMemo(
		() =>
			withRequests(
				beside === "log"
					? withNotes(
						told,
						agents.get(agentAuthor(id)),
						transcript.builds.find((build) => build.agents.some((agent) => agent.chat === id))?.branch,
						transcript.failures.filter((failure) => failure.from === id),
						transcript.older,
						running,
					)
					: told,
				transcript.approvals,
				(author, label) => author === user ? "you" : names[author] || label || unnamed(author),
				transcript.older,
			),
		[beside, id, told, agents, transcript.builds, transcript.failures, transcript.approvals, transcript.older, running, user, names],
	);
	const sends = useMemo(() => commentSends(transcript.planComments), [transcript.planComments]);
	const said = useMemo(
		() => new Map([...sends.values()].flatMap(({ entry, said }) => entry === undefined ? [] : [[entry, said]])),
		[sends],
	);
	const panels = usePanelFacts(channel.id);
	const canvases = useMemo(
		() => panelCards(panels, id, (author) => panelAuthor(author, names, agents)),
		[panels, id, names, agents],
	);
	const events = useMemo(
		() =>
			withCards(
				toEvents(
					drawn,
					channel.id,
					transcript.busy,
					{
						text: transcript.draft,
						model: model?.modelId,
						turn: transcript.turn,
					},
					names,
					senders,
					transcript.captions,
					transcript.recaps,
					transcript.reactions,
					(asker) => credit(asker, channel, user, names, senders),
					reviews,
					said,
					agents,
					own,
					origin,
					planners,
				),
				drawn,
				reviews,
				plans,
				channel.id,
				transcript.busy,
				connected,
				builds,
				canvases,
				transcript.turn,
				(messages) => withdrawal(messages, names, senders, agents),
			),
		[
			drawn,
			channel.id,
			transcript.busy,
			transcript.draft,
			transcript.turn,
			model,
			names,
			senders,
			transcript.captions,
			transcript.recaps,
			transcript.reactions,
			channel,
			user,
			reviews,
			plans,
			connected,
			said,
			agents,
			own,
			planners,
			builds,
			canvases,
		],
	);
	const timeline = useRef<ScrollViewHandle>(null);
	const [placed, setPlaced] = useLocalAtom(() => false);
	/** Gives the timeline the keyboard, also where it is too short to scroll; a press on it still gives it none. */
	const toTimeline = () => {
		const view = timeline.current?.viewport();
		if (!view) return;
		view.tabIndex = -1;
		view.focus({ preventScroll: true });
		// A window that goes to the background takes no keyboard from it.
		view.onblur = () => {
			if (document.activeElement !== view) view.removeAttribute("tabindex");
		};
	};
	/** Brings the person's own message into view, wherever they had scrolled. */
	const follow = useCallback(() => timeline.current?.follow(), []);
	const returnFromPlan = usePlanReturn(channel.id, id);
	const planActions = useMemo(
		() => ({
			mayApprove: mayAsk,
			open: (plan: string) => openPlan?.(plan),
			approve: (plan: string, hash: string) => {
				// Only an approval ends the composer's Plan session; a start may come while a revision is planned.
				const starting = transcript.plans.some((value) => value.id === plan && value.state === "approved");
				const returned = starting ? undefined : returnFromPlan();
				return host.channel(channel.id, { op: "plan-approve", chat: id, author: user, plan, hash }).then(
					() => returned?.(),
					(error: Error) =>
						void toast.error(starting ? "Could not start the plan" : "Could not approve the plan", { description: error.message }),
				);
			},
		}),
		[mayAsk, openPlan, channel.id, id, user, returnFromPlan, transcript.plans],
	);
	const buildActions = useMemo(
		() => ({
			mayStop: mayAsk,
			open: (chat?: number) => openWork?.(chat),
			stop: (build: string) =>
				host.channel(channel.id, { op: "build-stop", author: user, build }).then(
					() => {},
					(error: Error) => void toast.error("Could not stop the agents", { description: error.message }),
				),
			merge: (id: string) => {
				const build = started.find((value) => value.id === id);
				const pull = build?.branch && pulls.get(build.branch);
				return build && pull && channel.repo
					? mergePlan(channel.id, user, channel.repo, build, pull)
					: Promise.reject(new Error("No pull request"));
			},
		}),
		[mayAsk, openWork, channel.id, channel.repo, user, started, pulls],
	);
	const review = useMemo(
		() =>
			reviewActions(
				reviews,
				// A new review is a person's message, which a build's agent's chat takes from no one.
				mayAsk && !locked,
				(text) =>
					host.channel(channel.id, { op: "ask", chat: id, author: user, text }).then(
						() => {
							toast.dismiss(refusal(channel.id, id).id);
							follow();
						},
						(error: Error) => {
							toast.error("Could not ask for a new review", { ...refusal(channel.id, id), description: error.message });
						},
					),
				reviewTab(channel.id),
			),
		[reviews, mayAsk, locked, channel.id, id, user],
	);
	const byKey = useMemo(
		() => new Map(transcript.items.map((item) => [item.key, item])),
		[transcript.items],
	);
	const { since, until = 0 } = unread || {};
	const first = since === undefined
		? undefined
		: transcript.items.find((item) =>
			item.kind === "message" && item.author !== user && item.at > since && item.at <= until
			&& !item.system
		)?.key;
	// Mentions name people by GitHub login, as the channel's host counts them.
	const self = people[user]?.toLowerCase();
	const mentioned = useMemo(
		() =>
			new Set(
				self
					? transcript.items.flatMap((item) =>
						item.kind === "message" && item.author !== user && !item.deleted
							&& [...item.text.matchAll(MENTION)].some((match) => match[1]!.toLowerCase() === self)
							? [item.key]
							: []
					)
					: [],
			),
		[transcript.items, user, self],
	);
	// Reactions and deletions target stored entries; the streamed draft and tool-only replies have none.
	const actions = (uid: string) => {
		const item = byKey.get(uid);
		const stored = item?.entry !== undefined && !(item.kind === "message" && item.deleted);
		// An archived channel refuses changes to its history, and a build's agent's chat any person's edit.
		const open = stored && channel.state !== "archived";
		return { react: open, copy: stored && !!item.text, delete: open && !locked };
	};
	const [deleting, setDeleting] = useLocalAtom<string | undefined>(() => undefined);
	// Only a person's own stored messages are edited, and an archived channel refuses edits. Plan
	// comments are edited in the Plan tab, not as the message that sent them.
	const editable = useMemo(
		() =>
			new Set(
				channel.state === "archived" || locked
					? []
					: transcript.items.flatMap((item) =>
						item.kind === "message" && item.author === user && !item.deleted && !said.has(item.entry) ? [item.key] : []
					),
			),
		[transcript.items, user, channel.state, locked, said],
	);
	const [editing, setEditing] = useLocalAtom<string | undefined>(() => undefined);
	const edited = editing === undefined || !editable.has(editing) ? undefined : byKey.get(editing);
	const act = (
		request: { op: "react"; emoji: string; remove: boolean } | { op: "delete" },
		uid: string,
	) => {
		const entry = byKey.get(uid)!.entry!;
		host.channel(channel.id, { ...request, chat: id, author: user, entry }).catch((error: Error) =>
			toast.error(
				request.op === "react" ? "Could not react" : "Could not delete the message",
				{ description: error.message },
			)
		);
	};
	// Keyed by Tailscale login for message authors and by GitHub login for mentions.
	const avatars = useMemo(
		() =>
			Object.fromEntries(
				Object.entries(people).flatMap(([login, github]) => {
					const src = githubPicture(github, 64);
					return src ? [[login, src], [github, src]] : [];
				}),
			),
		[people],
	);
	// The agent's replies carry Neuve's mark; Ace's mentions and composer never see this key.
	const agentAvatar = useAgentAvatar();
	const timelineAvatars = useMemo(
		() => ({ ...avatars, [AGENT]: agentAvatar }),
		[avatars, agentAvatar],
	);
	// Another channel's agent is Neuve too.
	const others = useMemo(
		() =>
			Object.fromEntries(
				transcript.items.flatMap((item) => item.kind === "message" && item.author.startsWith("agent@") ? [[item.author, agentAvatar]] : []),
			),
		[transcript.items, agentAvatar],
	);
	// A name saved with a message can match someone else's login, so a hosted sender's picture goes by ID.
	const senderAvatars = useMemo(
		() =>
			hosted
				? Object.fromEntries(Object.entries({ ...timelineAvatars, ...others }).filter(([key]) => key === AGENT || key in others || people[key]))
				: { ...timelineAvatars, ...others },
		[timelineAvatars, others, people],
	);
	const roles = useMemo(
		() => Object.fromEntries([...agents].map(([author, agent]) => [author, agent.role])),
		[agents],
	);
	const mentions = useMemo(() => [
		...Object.entries(timelineAvatars).map(([name, avatar]) => ({ name, avatar, own: name.toLowerCase() === self })),
		{ name: AGENT_ALIAS.name, avatar: agentAvatar },
		...(githubNames ? [] : Object.values(people).filter(mentionable).map((name) => ({ name, person: true, own: name.toLowerCase() === self }))),
		...[...agents.values()].map((agent) => ({ name: mentionName(agent) })),
	], [timelineAvatars, agentAvatar, agents, people, self]);
	const chats = useDetail(thread ? channel.id : "", "info")?.chats;
	const neuve = useMemo(
		() => thread ? neuveMention(transcript.builds, chats ?? [], agentAvatar) : undefined,
		[thread, transcript.builds, chats, agentAvatar],
	);
	const presence = useSyncExternalStore(host.subscribe, () => host.presence);
	const roster = useRoster();
	// Mentions name people by GitHub login. A name still holding @ is a Tailscale login with no
	// GitHub account, or an agent from another channel (`agent@<prefix>`), and can't be mentioned.
	const memberNames = useMemo(() => {
		const self = people[user] || user;
		const names = new Set([
			...present(presence[channelProject(channel)], self, channel.id).map((value) => value.name),
			...transcript.items.flatMap((item) =>
				// A hosted service's user ID is no name to mention someone by.
				item.kind === "message" && !item.system && (people[item.author] || !hosted) ? [people[item.author] || item.author] : []
			),
			...(roster || []).map((member) => member.github || member.login),
		]);
		return [...names].filter((name) => name !== self && !isAgentAlias(name) && mentionable(name)).join("\n");
	}, [people, user, presence, channel, transcript.items, roster]);
	// The same list while the names stay the same, however often the transcript grows: the message box redraws with it.
	const members = useMemo(
		() => memberNames ? memberNames.split("\n").map((name) => ({ name, avatar: avatars[name] })) : [],
		[memberNames, avatars],
	);
	const usage = useMemo(() => chat?.usage && <Usage value={chat.usage} context={chat.context} />, [chat?.usage, chat?.context]);
	const typing = useFresh(transcript.typing, (at) => at).map(([author]) => author).filter((author) => author !== user)
		.map((author) => names[author] || unnamed(author));
	const results = useMemo(
		() =>
			transcript.items.reduce(
				(sum, item) =>
					item.kind === "reply" ? sum + item.tools.filter((tool) => tool.result).length : sum,
				0,
			),
		[transcript.items],
	);

	// Replay delivers one event at a time; the sidebar reads the transcript once it is complete.
	const items = transcript.live ? transcript.items : undefined;
	useEffect(() => {
		if (beside) return;
		const { info, turn, shared, sharedLive, desktop, desktopLive, permissions, permissionsLive, isolated } =
			transcript;
		publish(channel.id, {
			info,
			items,
			turn,
			busy: transcript.live ? transcript.busy : undefined,
			shared,
			sharedLive,
			desktop,
			desktopLive,
			permissions,
			permissionsLive,
			isolated,
		});
	}, [
		beside,
		channel.id,
		transcript.info,
		items,
		transcript.turn,
		transcript.live,
		transcript.busy,
		transcript.shared,
		transcript.sharedLive,
		transcript.desktop,
		transcript.desktopLive,
		transcript.permissions,
		transcript.permissionsLive,
		transcript.isolated,
	]);

	// A subagent's chat, or one made in another window, is announced only by the requests it makes.
	const requesting = useRequestChats(channel.id);
	const listed = transcript.info?.chats;
	useEffect(() => {
		if (!beside && listed && requesting.split(" ").some((each) => each && !listed.some((chat) => `${chat.id}` === each))) {
			transcript.refresh();
		}
	}, [beside, requesting, !listed]);

	useEffect(() => {
		if (transcript.live && !beside) {
			publish(channel.id, {
				plans: { chat: id, list: transcript.plans },
				reviews: { chat: id, ...shown },
				planComments: { chat: id, list: transcript.planComments, sends: transcript.commentSends },
				builds: { list: transcript.builds, failures: transcript.failures, thread: transcript.agentThread },
			});
		}
	}, [
		beside,
		channel.id,
		id,
		transcript.live,
		transcript.plans,
		shown,
		transcript.planComments,
		transcript.commentSends,
		transcript.builds,
		transcript.failures,
		transcript.agentThread,
	]);

	const heard = thread && transcript.live
		? transcript.items.findLast((item) => item.kind === "message" && item.author !== user)?.at
		: undefined;
	useEffect(() => publish(channel.id, { heard }), [channel.id, heard]);

	useEffect(() => {
		if (transcript.live && !beside) onWork?.();
	}, [transcript.live, transcript.busy, results, onWork, beside]);
	return (
		<>
			<div
				className={`relative min-h-0 flex-1 ${log ? placed ? LOG : failed ? "grid min-h-40" : "grid min-h-[100cqh]" : ""}`}
				hidden={log && transcript.live && !events.length}
				data-placeholder={log && !placed && !failed || undefined}
				onWheelCapture={target && (() => publish(channel.id, { target: null }))}
			>
				{transcript.live
					? (
						<ReviewActionsProvider value={review}>
							<PlanActionsProvider value={planActions}>
								<BuildActionsProvider value={buildActions}>
									<CanvasOpenProvider value={openCanvas ?? null}>
										<Timeline
											ref={timeline}
											className={log
												? "overflow-visible"
												: "h-full min-h-0 contain-paint scroll-pt-12 focus-visible:-outline-offset-2"}
											events={events}
											working={transcript.busy || undefined}
											agent={own ? undefined : AGENT}
											currentUser={{ login: user, own: [user] }}
											unread={first}
											target={left ? undefined : target?.call}
											summary={channel.summary}
											catchUp={!thread}
											log={!log ? undefined : beside === "steps" ? "steps" : "all"}
											mentioned={mentioned}
											actions={actions}
											onReact={(uid, emoji) => {
												const entry = byKey.get(uid)!.entry!;
												const remove = !!transcript.reactions[entry]?.some((value) =>
													value.from === user && value.emoji === emoji
												);
												act({ op: "react", emoji, remove }, uid);
											}}
											onCopy={(uid) => {
												const item = byKey.get(uid)!;
												const sent = said.get(item.entry!);
												navigator.clipboard.writeText(sent ? commentWords(sent) : item.text).then(
													() => toast("Copied message"),
													(error) =>
														toast.error("Could not copy the message", { description: error.message }),
												);
											}}
											onDelete={setDeleting}
											onLink={(href, uid) => {
												const item = uid === undefined ? undefined : byKey.get(uid);
												// A path an agent wrote is in its own folder.
												const from = item?.kind === "message"
													? transcript.builds.flatMap((build) => [build.chat, ...build.agents.map((agent) => agent.chat)])
														.find((chat) => agentAuthor(chat) === item.author)
													: undefined;
												window.open(linkedFile(href, channel.id, from ?? id, origin) ?? href, "_blank", "noopener,noreferrer");
											}}
											editable={editable}
											editing={edited?.key}
											onEdit={setEditing}
											avatars={senderAvatars}
											mentions={mentions}
											openSender={(sender) => {
												const source = senders.get(sender);
												return source && (() => onOpen(source));
											}}
											// The first row says the channel was created only once the chat's start is loaded.
											intro={transcript.older || beside
												? undefined
												: { name: channel.name, createdAt: Math.floor(channel.created / 1000) }}
											onRangeChange={(range) => {
												setPlaced(true);
												// Older rows of a chat below the one read would push what is in view away, and go on loading while its first row is there.
												if (range.read && range.start === 0 && range.end > 0) transcript.more();
											}}
											// The Diff tab shows the channel's own chat, not an agent's beside it.
											onFileOpen={beside ? undefined : diff}
											onDiffFileOpen={beside ? undefined : diff}
											onReviewChanges={!beside && diff ? () => diff() : undefined}
											onPlanOpen={planned && openPlan ? () => openPlan() : undefined}
											roles={roles}
										/>
									</CanvasOpenProvider>
								</BuildActionsProvider>
							</PlanActionsProvider>
						</ReviewActionsProvider>
					)
					: offline
					? <OfflineHost name={channel.name} host={channel.host} />
					: (
						<div
							className="grid h-full place-content-center justify-items-center gap-3 px-6 text-center text-sm text-muted-foreground"
							role={failed ? "alert" : "status"}
						>
							<p>
								{changing
									|| failed
									|| notice
									|| (transcript.restarting
										? "Channel is restarting…"
										: channel.state === "dormant"
										? "Starting channel…"
										: "Loading chat…")}
							</p>
							{failed && (
								<Button
									onClick={() => {
										transcript.retry();
										retryRequests(channel.id);
									}}
								>
									Try again
								</Button>
							)}
						</div>
					)}
			</div>
			{deleting && (
				<DeleteMessage
					onDelete={() => {
						act({ op: "delete" }, deleting);
						setDeleting(undefined);
					}}
					onCancel={() => setDeleting(undefined)}
				/>
			)}
			{log && status && (
				<p className="flex gap-[8px] border-t border-border py-1.5 pr-3 pl-[86px] text-ui @max-[35rem]:pl-[80px]" role="status">
					{status === retrying && <Spinner className="h-lh" />}
					{status}
				</p>
			)}
			{/* The notes above the column stand on this one, which doesn't clip them. */}
			<div hidden={log && !(transcript.live && (question || approvals.length))} className="utils:max-width relative z-20 flex min-h-0 flex-col">
				{typing.length > 0 && (
					<ChatStatus data-typing className="absolute inset-x-5 bottom-full" typing={typing} disclaimer="" />
				)}
				{/*
				 * A card that asks for an answer always keeps some height, and the failed checks' notice a line. Where that
				 * leaves the box too little they scroll together, with room under the line being written for Send, and over the
				 * first thing for its focus ring. None of it depends on where the keyboard is: a press moves it, and must move
				 * nothing else. The files waiting to be sent rise over the chat, and so does the light of a recording; the chat keeps the pointer around them.
				 */}
				<div className="-mt-1 grid min-h-0 [anchor-name:--message-box] scroll-pt-1 scroll-pb-29 grid-cols-1 grid-rows-[minmax(var(--least,0px),max-content)_max-content_auto_1fr_auto] overflow-y-auto px-3 pt-1 pb-3 has-[[aria-label=Attachments],.is-recording]:pointer-events-none has-[[aria-label=Attachments],.is-recording]:-mt-9 has-[[aria-label=Attachments],.is-recording]:pt-9 has-[.is-recording]:-mx-5 has-[.is-recording]:px-8 *:pointer-events-auto has-[[data-slot=request-card]]:[--least:--spacing(30)] not-has-[[data-slot=request-card]]:has-[[data-slot=checks]]:[--least:--spacing(11.5)]">
					{/* Scrolls only once the message's text is down to its smallest. */}
					<div className="overflow-y-auto">
						{status && !log && <p className="pb-2 text-center text-xs text-muted-foreground" role="status">{status}</p>}
						{transcript.live && !transcript.left && !beside && (
							<Announcements
								who={own ? agentName(own.agent) : AGENT_ALIAS.label}
								reply={finishedReply(transcript.items, transcript.busy, transcript.turn)}
								question={question}
								approvals={approvals}
							/>
						)}
						{transcript.live && question && (
							<Question
								key={question.call}
								channel={channel}
								chat={id}
								call={question}
								user={user}
								mayAnswer={channel.owner === user || transcript.shared !== false}
							/>
						)}
						{transcript.live && approvals.length > 0 && (
							<div className="max-h-[60vh] overflow-y-auto">
								{approvals.map((view) => (
									<Approval
										key={view.request}
										channel={channel.id}
										chat={id}
										user={user}
										view={view}
										mayAnswer={mayAsk}
										owner={names[channel.owner] || unnamed(channel.owner)}
									/>
								))}
							</div>
						)}
						{/* On the work log each agent's own section asks. */}
						{transcript.live && !log && asking.map((agent) => (
							<AgentAsks
								key={agent.chat}
								channel={channel}
								chat={agent.chat}
								name={agent.name}
								user={user}
								mayAnswer={mayAsk}
							/>
						))}
						{transcript.live && !beside && <Checks channel={channel} chat={id} user={user} returnFocus={toTimeline} />}
						{/* What waits for an agent is read where it was written. */}
						{transcript.live && !log && (
							<MessageQueue
								messages={transcript.queue}
								said={sends}
								people={names}
								channels={senders}
								agents={agents}
								locked={locked}
							/>
						)}
					</div>
					{edited && (
						<EditMessage
							key={edited.key}
							channel={channel.id}
							chat={id}
							user={user}
							entry={edited.entry!}
							text={edited.text}
							chatMode={chat && (chat.mode ?? "ace")}
							accessory={usage}
							agents={channel.owner === user || transcript.shared === true}
							members={members}
							builds={transcript.builds}
							thread={thread}
							neuve={neuve}
							onDone={() => setEditing(undefined)}
						/>
					)}
					{locked && !log && transcript.live && transcript.busy && (
						<div className="flex justify-end">
							<StopAgent channel={channel.id} chat={id} user={user} mayAsk={mayAsk} />
						</div>
					)}
					{/* Hidden rather than unmounted, so its draft and attachments wait out the edit. */}
					{!locked && (
						<div className={edited ? "hidden" : "contents"}>
							<MessageBox
								channel={channel}
								chat={id}
								thread={thread}
								chatMode={chat && (chat.mode ?? "ace")}
								user={user}
								current={model}
								currentEffort={chat?.effort}
								pending={chat?.pending}
								automatic={transcript.info?.automatic}
								busy={transcript.busy}
								waiting={waiting}
								shared={transcript.shared}
								ready={transcript.live && !changing && channel.state !== "archived"}
								draft={draft}
								onDraftLoaded={onDraftLoaded}
								onSent={follow}
								returned={transcript.returned}
								failure={failure}
								onProviders={onProviders}
								accessory={usage}
								members={members}
								builds={transcript.builds}
								neuve={neuve}
								plan={planned}
								canAttach={!edited}
							/>
							{hosted && transcript.live && !transcript.items.length && <TeamNotice what="this channel" host={channel.host} />}
						</div>
					)}
				</div>
			</div>
		</>
	);
});
