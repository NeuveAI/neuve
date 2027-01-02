import { type AgentName, PLAN_COMMENT_TOOL, PLAN_TOOL, type QueuedMessage, type Reactions } from "@ace/channel/protocol";
import type { Listing, People } from "@ace/host/protocol";
import type { Event, Note } from "@ace/ui";
import { recordTime } from "@ace/ui/time";
import type { WorkKind } from "@neuve/runtime/approval";

import { AGENT_ALIAS, withAgentMention } from "./agent-mention";
import { commandLine, filesLine, visible } from "./approval-card";
import { agentAuthor, agentName, mentionName } from "./build-card";
import { agentError, hosted, unnamed } from "./hosted";
import { placement } from "./placement";
import { panelTool } from "./panel-card";
import { planTool } from "./plan-card";
import { commentWords, type Said } from "./plan-comments";
import { type ReviewCards, reviewNotice, reviewTool, wakeNote, wakePhase } from "./review-card";
import type { Item, Tool } from "./transcript";
import { underWay } from "./under-way";

/** The sender value of this channel's agent, which also keys its avatar. */
export const AGENT = "ace:agent";

/**
 * Where the host serves a file a chat linked in its reply, or undefined for a web link. A file link
 * is a `file:` URL on this machine or a path, absolute or relative to the chat's folder, and loses
 * any `:line`, `:line:col` or `#L12C3` suffix, since the file opens whole.
 */
export function linkedFile(href: string, channel: string, chat: number, origin = ""): string | undefined {
	const suffix = /(?:#L\d+(?:C\d+)?|:\d+(?::\d+)?)$/;
	const bare = href.replace(suffix, "");
	let path: string;
	try {
		if (/^file:/i.test(href)) {
			const url = new URL(href);
			if (url.host && url.host !== "localhost") return undefined;
			path = decodeURIComponent(url.pathname).replace(suffix, "");
		} else if (!bare || bare.startsWith("#") || bare.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(bare)) {
			return undefined;
		} else {
			path = decodeURIComponent(bare);
		}
	} catch {
		return undefined;
	}
	return path ? `${origin}/files/${channel}/${chat}/${encodeURIComponent(path)}` : undefined;
}

/**
 * Channels on the viewed channel's host keyed by the author their agent's messages carry. The prefix
 * outlives renames, so messages sent before one still find their channel.
 */
export function sources(channels: Listing[], host: string): Map<string, Listing> {
	return new Map(
		channels.flatMap((channel) =>
			channel.host === host && channel.prefix ? [[`agent@${channel.prefix.slice(channel.prefix.lastIndexOf("/") + 1)}`, channel]] : []
		),
	);
}

/**
 * Human authors are Tailscale logins; without a known GitHub login, the name before the domain
 * reads as a handle. A build's agent goes by its role; other agent authors name the chat or
 * channel after the `@`, so they stay whole.
 */
export function authorName(
	author: string,
	people: People,
	channels: Map<string, Listing>,
	agents?: ReadonlyMap<string, AgentName>,
): string {
	const agent = agents?.get(author);
	if (agent) return agentName(agent, [...agents!.values()]);
	const source = channels.get(author);
	if (source) return `#${source.name}`;
	if (author.startsWith("agent@")) return author;
	return people[author] || unnamed(author).split("@")[0]!;
}

const CHANNELS: Parameters<typeof authorName>[2] = new Map();

/** Who made or changed a canvas: a person, a build's agent by its role, or the channel's agent. */
export function panelAuthor(author: string, people: People, agents: ReadonlyMap<string, AgentName>): string {
	return author.startsWith("agent@") && !agents.has(author) ? AGENT_ALIAS.label : authorName(author, people, CHANNELS, agents);
}

/**
 * What to call each person in a chat: their current name, else on a hosted service the one verified
 * with their newest message here. For display only: a saved name says nothing about who can be
 * mentioned, whose picture to show or who may act.
 */
export function chatNames(items: Item[], people: People): People {
	if (!hosted) return people;
	const saved: People = {};
	for (const item of items) {
		if (item.kind !== "message" || people[item.author] || item.author.startsWith("agent@")) continue;
		const label = item.label?.trim();
		if (label) saved[item.author] = label;
	}
	return Object.keys(saved).length ? { ...people, ...saved } : people;
}

/**
 * People get withdrawn messages back as drafts. Another channel's agent has no composer, so its
 * message stays withdrawn, and naming that channel tells whoever stopped where to follow up.
 */
function withdrawal(
	messages: QueuedMessage[],
	people: People,
	channels: Map<string, Listing>,
	roles: ReadonlyMap<string, AgentName>,
): string {
	const names = (authors: string[]) =>
		[...new Set(authors)].map((author) => authorName(author, people, channels, roles)).join(", ");
	// The host's review wake belongs to no person, so it is neither returned nor named.
	const notes = messages.filter((message) => reviewNotice(message));
	const others = messages.filter((message) => !message.system);
	const humans = others.filter((message) => !message.author.startsWith("agent@"));
	const agents = others.filter((message) => message.author.startsWith("agent@"));
	const lines = [];
	if (humans.length) {
		const many = humans.length > 1;
		lines.push(
			`Returned ${humans.length} queued ${many ? "messages" : "message"} to ${
				names(humans.map((message) => message.author))
			} as ${many ? "drafts" : "a draft"}.`,
		);
	}
	if (agents.length) {
		const count = agents.length === 1 ? "a queued message" : `${agents.length} queued messages`;
		lines.push(`Withdrew ${count} from ${names(agents.map((message) => message.author))}.`);
	}
	if (notes.length) lines.push("Withdrew Neuve's note telling the agent the review ended.");
	return lines.join(" ");
}

/**
 * Who asked for a teammate's run and what ran it, written for the viewer. A local channel's agents
 * run as its owner on the owner's host with the owner's model keys; a hosted or cloud channel's
 * service runs them with its own keys, and a team's workspace with the team's model account.
 */
export function credit(
	asker: string,
	channel: Listing,
	user: string,
	people: People,
	channels: Map<string, Listing>,
): string | undefined {
	if (asker === channel.owner || asker.startsWith("agent@")) return;
	const name = (login: string) => login === user ? "you" : authorName(login, people, channels);
	const place = placement(channel);
	const where = place.kind === "workspace"
		? `ran on ${place.host} with the team's model account`
		: place.kind === "cloud"
		? `ran in a cloud container on ${place.service} with its key`
		: place.kind === "hosted"
		? `ran on ${place.workspace} with ${place.service}'s key`
		: channel.owner === user
		? `ran on your ${place.host} with your key`
		: `ran on ${name(channel.owner)}'s ${place.host} with their key`;
	return `asked by ${name(asker)} · ${where}`;
}

/** The agent's answer to a plan comment, which is its words to the person, not a tool's output. */
function commentAnswer(tool: Tool) {
	if (tool.name !== PLAN_COMMENT_TOOL || !tool.result || tool.result.error) return;
	const { text } = tool.args as { text?: unknown };
	return typeof text === "string" ? text : undefined;
}

/** Work a runtime did by itself is stored under one tool name, so its row is named by what it did. */
function ownWork({ name, args }: Tool): { name: string; summary?: string; paths?: string[] } | undefined {
	if (name !== "runtime_work") return;
	const { kind, input } = (args ?? {}) as { kind?: WorkKind; input?: Record<string, unknown> };
	const text = (value: unknown) => typeof value === "string" ? value : "";
	switch (kind) {
		case "command":
			return { name: "bash", summary: commandLine(text(input?.command)) };
		case "file-change": {
			const changes = Array.isArray(input?.changes) ? input.changes as { path?: unknown }[] : [];
			const paths = changes.map(({ path }) => text(path));
			return { name: "patch", summary: filesLine(paths), paths };
		}
		case "web-search":
			return { name: "web_search", summary: visible(text(input?.query)) };
		case "tool":
			return { name: visible(text(input?.tool)) || name, summary: visible(text(input?.server)) };
	}
}

/** How a call stands. One a person, a restart or a handoff cut short was stopped, unless it was refused first, and one with no result left nothing to tell. */
export function statusOf(
	{ result, unrun }: { result?: Pick<NonNullable<Tool["result"]>, "error" | "stopped" | "interrupted" | "handoff">; unrun?: boolean },
	busy: boolean,
): Event.Message.Content.Tool["status"] {
	if (!result) return busy ? "start" : "unknown";
	if (result.handoff || !unrun && (result.stopped || result.interrupted)) return "stopped";
	return result.error ? "error" : "success";
}

/** The name, words and result a call's row shows in place of its own. */
function shownAs(call: Tool, reviews: ReviewCards): { name: string; summary?: string; result?: string; paths?: string[] } | undefined {
	return reviewTool(call, reviews) ?? planTool(call) ?? panelTool(call) ?? ownWork(call);
}

/** Where the host at `origin` serves an image of a call's result; `chat` is the one that stored it. */
export function imageAddress(origin: string, channel: string, chat: number, call: string, index: number): string {
	return `${origin}/images/${channel}/${chat}/${encodeURIComponent(call)}/${index}`;
}

function tool(
	tool: Tool,
	busy: boolean,
	reviews: ReviewCards,
	image: (chat: number, call: string, index: number) => string,
	caption?: string,
	recap?: string,
	shownAt?: number,
): Event.Message.Content.Tool {
	// Neuve's review tools and the tools that write plans and canvases read as one plain line; their state lives in their card.
	const review = shownAs(tool, reviews);
	return {
		type: "tool",
		id: tool.call,
		name: review?.name ?? tool.name,
		arguments: review
			? { ...(review.summary ? { summary: review.summary } : {}), ...(review.paths ? { paths: review.paths } : {}) }
			: (tool.args ?? {}) as Record<string, unknown>,
		status: statusOf(tool, busy),
		...(caption ? { caption } : {}),
		...(recap ? { recap } : {}),
		...(tool.requests ? { requests: tool.requests } : {}),
		...(tool.unrun ? { unrun: true } : {}),
		...(tool.unrun && !tool.requests
			? { result: { content: "The run ended while the agent was writing this call." } }
			: {}),
		...(tool.result
			? {
				result: {
					// Why a call never began is in the channel's words alone.
					content: (tool.unrun ? undefined : review?.result) ?? tool.result.text,
					...(tool.result.at === undefined || tool.unrun ? {} : { at: recordTime(tool.result.at, shownAt) }),
					...(tool.result.images
						? {
							images: tool.result.images.map(({ chat }, index) => image(chat, tool.call, index)),
						}
						: {}),
				},
			}
			: {}),
		...(!tool.result && tool.progress
			? {
				result: {
					content: tool.progress.truncated
						? `… earlier output not shown\n${tool.progress.text}`
						: tool.progress.text,
				},
			}
			: {}),
	};
}

/**
 * Channel transcript items in the shape the original timeline renders. The streamed draft joins
 * the timeline as the newest agent message so it is laid out and scrolled like the rest.
 */
/**
 * A message's text as the timeline draws it. A send of plan comments is drawn as the person's own
 * words from `sends`, and the channel names no one in it, so no `@name` in it is drawn as a mention.
 */
export function withMention(item: { entry?: number; invoked: boolean; text: string }, sends: ReadonlyMap<number, Said[]>) {
	let said = item.entry === undefined ? undefined : sends.get(item.entry);
	if (said) return commentWords(said, true);
	return item.invoked ? withAgentMention(item.text) : item.text;
}

export function toEvents(
	items: Item[],
	topic: string,
	busy: boolean,
	draft: { text: string; model?: string; turn?: number },
	people: People,
	channels: Map<string, Listing>,
	captions: Record<string, string>,
	recaps: Record<string, string>,
	reactions: Reactions,
	by: (asker: string) => string | undefined,
	reviews: ReviewCards,
	sends: ReadonlyMap<number, Said[]> = new Map(),
	agents: ReadonlyMap<string, AgentName> = new Map(),
	/** The build's agent this chat is, whose replies go by its role. */
	self?: { author: string; agent: AgentName },
	/** The host's origin for its image route, empty when the host serves this page. */
	origin = "",
	/**
	 * Given in the agent thread alone: the authors the chats that planned write as, each drawn as Neuve.
	 * A message there also names whom it was to.
	 */
	planners?: ReadonlySet<string>,
): Event[] {
	// A run answers the newest message that invoked it, as the channel's run end reports.
	let asker: string | undefined;
	const name = (author: string) =>
		planners?.has(author) ? AGENT_ALIAS.label : authorName(author, people, channels, agents);
	const image = (chat: number, call: string, index: number) => imageAddress(origin, topic, chat, call, index);
	// The parts are the only names drawn as mentions: an agent's name only where `listed`, the
	// agents the message reached, holds it. The parser decides where a mention sits, so any `@name`,
	// bold included, is offered here.
	const names = new Set([...agents.values()].map(mentionName));
	if (planners) names.add(AGENT_ALIAS.name);
	const text = (value: string, listed: ReadonlySet<string> = new Set()): Event.Message.Content.Text => {
		const parts = [...value.matchAll(/@([\w-]+)/g)].flatMap((match) => {
			const name = match[1]!.toLowerCase();
			return names.has(name) && !listed.has(name)
				? []
				: [{ type: "mention" as const, value: match[1]!, index: match.index }];
		});
		return { type: "text", text: value, parts };
	};
	const noted = (note: Note, value: string, at?: number, detail?: string) => ({
		...text(value),
		note,
		...(at === undefined ? {} : { at: Math.floor(at / 1000) }),
		...(detail ? { detail } : {}),
	});
	const sender = (model: string | undefined): Event.Sender.Agent => {
		const value = [model, asker && by(asker)].filter(Boolean).join(" · ");
		return {
			kind: "agent",
			value: self?.author ?? AGENT,
			display: self ? agentName(self.agent, [...agents.values()]) : AGENT_ALIAS.label,
			...(value ? { credit: value } : {}),
		};
	};
	const events = items.map((item) => {
		const reacted = item.entry === undefined ? undefined : reactions[item.entry];
		const base = {
			id: `${topic}::${item.key}`,
			uid: item.key,
			type: "message",
			topic,
			created_at: Math.floor(item.at / 1000),
			...(reacted
				? {
					reactions: reacted.map(({ from, emoji }) => ({
						from,
						display: name(from),
						emoji,
					})),
				}
				: {}),
		} as const;
		// The host's notify wake reads as a quiet Neuve row, and the run it starts was asked by no one.
		const wake = wakeNote(item);
		if (wake) {
			asker = undefined;
			return {
				...base,
				type: "neuve:review:told",
				review: wake.review,
				phase: wakePhase(reviews, wake.review),
			} as Event;
		}
		if (item.kind === "message") {
			// The host's brief to a build's agent is Neuve's, and the run it starts was asked by no one.
			const brief = item.system?.kind === "neuve:build:brief";
			if (brief) asker = undefined;
			else if (item.invoked) asker = item.author;
			const listed = new Set(
				(item.agents ?? []).flatMap((chat) => {
					const agent = agents.get(agentAuthor(chat));
					if (planners?.has(agentAuthor(chat))) return [AGENT_ALIAS.name];
					return agent ? [mentionName(agent)] : [];
				}),
			);
			const to = planners && (item.to ? [item.to] : item.agents?.map(agentAuthor));
			return {
				...base,
				sender: {
					...(brief || planners?.has(item.author)
						? { kind: "user", value: AGENT, display: AGENT_ALIAS.label }
						: { kind: "user", value: item.author, display: name(item.author) }),
					...(to?.length ? { credit: `to ${to.map(name).join(", ")}` } : {}),
				},
				...(item.edited && !item.deleted ? { last_updated: Math.floor(item.edited / 1000) } : {}),
				content: item.deleted ? [text("Message deleted")] : [
					// Every input to a build's agent asks that agent, so no @neuve is drawn there.
					item.entry !== undefined && sends.has(item.entry)
						? { type: "text" as const, text: withMention(item, sends), parts: [] }
						// Agents' talk names no one by text, so no `@name` in it is drawn as a mention.
						: planners && item.author.startsWith("agent@")
						? { type: "text" as const, text: item.text, parts: [] }
						: text(brief || self ? item.text : withMention(item, sends), listed),
					...(item.images || []).map((image) => ({
						type: "image" as const,
						image: `data:${image.mimeType};base64,${image.data}`,
					})),
					// Contents travel in the transcript, not at a URL; the block opens them.
					...(item.files || []).map((file) => ({
						type: "file" as const,
						name: file.name,
						file: "",
						text: file.text,
					})),
				],
			} as Event;
		}
		if (item.kind === "review-commits") {
			const { review, branch, reviewedHead, head, label } = item;
			return {
				...base,
				type: "neuve:review:new-commits",
				review,
				branch,
				reviewedHead,
				head,
				label,
			} as Event;
		}
		if (item.kind === "review-requested") {
			return { ...base, type: "neuve:review:card", call: `request:${item.review}` } as Event;
		}
		// Models narrate before calling tools, so the text introduces the group that follows it.
		const content: Event.Message.Agent["content"] = !item.text ? [] : [item.note ? noted(item.note, item.text, undefined, item.detail && agentError(item.detail)) : text(item.text)];
		for (const call of item.tools) {
			const answer = commentAnswer(call);
			content.push(answer === undefined ? tool(call, underWay(item, busy, draft.turn), reviews, image, captions[call.call], recaps[call.call], item.at) : text(answer));
		}
		for (const call of item.tools) {
			const name = shownAs(call, reviews)?.name ?? call.name;
			if (call.result?.interrupted && !call.unrun) {
				content.push(
					noted("info", `The channel restarted while ${name} ran, so it may have partially run.`, call.result.at),
				);
			}
			if (call.result?.handoff) {
				content.push(noted("stopped", call.unrun ? `Did not run ${name} because of a message from another channel.` : `Stopped ${name} for a message from another channel.`, call.result.at));
			}
		}
		if (item.error) content.push(noted("failed", `Run failed: ${agentError(item.error)}`));
		if (item.stopped) {
			content.push(
				noted(
					"stopped",
					item.stopper
						? `Stopped by ${name(item.stopper)}.`
						: "Stopped.",
					item.stoppedAt,
				),
			);
		}
		if (item.withdrawn) content.push(noted("stopped", withdrawal(item.withdrawn, people, channels, agents), item.stoppedAt));
		return {
			...base,
			sender: sender(item.model),
			run: item.turn?.toString(),
			content,
			// Each reply carries the mode its own run ran in, so earlier replies keep their label. A turn
			// that only wrote the plan sends no reply, but the plan tool succeeds only in plan mode.
			...(item.mode === "plan"
					|| item.tools.some((tool) => tool.name === PLAN_TOOL && tool.result && !tool.result.error)
				? { agent: { mode: "plan" } }
				: {}),
		} as Event;
	});
	if (!draft.text) return events;
	events.push({
		id: `${topic}::draft`,
		uid: "draft",
		type: "message",
		topic,
		created_at: Math.floor(Date.now() / 1000),
		sender: sender(draft.model),
		run: draft.turn?.toString(),
		content: [text(draft.text)],
		streaming: true,
	} as Event);
	return events;
}
