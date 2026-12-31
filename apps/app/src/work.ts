import type { GithubItem } from "@ace/channel/protocol";
import type { GitHubExternalRef } from "@ace/host/extension-protocol";
import type { Listing } from "@ace/host/protocol";

/** A pull request or issue for the viewer, with the channel already on it. */
export type Work = { item: GithubItem; reason: string; channel?: Listing };

const ROWS = 10;

export function itemRef(item: GithubItem): GitHubExternalRef {
	return { provider: "github", repo: new URL(item.url).pathname.split("/").slice(1, 3).join("/"), kind: item.kind === "prs" ? "pull-request" : "issue", number: item.number, url: item.url };
}

const name = ({ repo, kind, number }: GitHubExternalRef) => `${repo.toLowerCase()} ${kind} ${number}`;

/**
 * Finds the channel already on an item: the one whose lane pushed the pull request, or one started
 * on the item. A lane's branch is `<channel prefix>/<lane>`, a lane name has no `/`, and prefixes are
 * unique on a host. The viewer's own channel wins over a teammate's, and archived ones are on nothing.
 */
export function channelOn(channels: Listing[], user: string): (item: GithubItem) => Listing | undefined {
	const branches = new Map<string, Listing>();
	const started = new Map<string, Listing>();
	const add = (found: Map<string, Listing>, key: string, channel: Listing) => {
		if (found.get(key)?.owner !== user) found.set(key, channel);
	};
	for (const channel of channels) {
		if (channel.state === "archived") continue;
		add(branches, channel.prefix || channel.name, channel);
		for (const item of channel.items ?? []) add(started, name(item), channel);
	}
	return (item) => {
		const end = item.head?.lastIndexOf("/") ?? -1;
		const found = [end > 0 ? branches.get(item.head!.slice(0, end)) : undefined, started.get(name(itemRef(item)))];
		return found.find((channel) => channel?.owner === user) ?? found.find(Boolean);
	};
}

/** A channel's plans that wait for `user` to approve them, newest last. Nobody approves one in an archived channel. */
export const awaiting = (channel: Listing, user: string) =>
	channel.owner === user && channel.state !== "archived" ? channel.plans?.drafts ?? [] : [];

export type Draft = { channel: Listing; chat: number; id: string; title: string };

/**
 * The plans in the viewer's channels that wait for approval, newest first in each channel. A channel
 * with an open pull request of theirs already stands in the list with it, and nobody can approve one offline.
 */
export function draftPlans(channels: Listing[], user: string, work: Work[]): Draft[] {
	const pulled = new Set(work.map(({ item, channel }) => item.kind === "prs" ? channel?.id : undefined));
	return channels.flatMap((channel) =>
		pulled.has(channel.id) || channel.state === "offline" ? [] : awaiting(channel, user).map((draft) => ({ channel, ...draft })).reverse()
	);
}

/**
 * Old Ace's ranking: items with a channel first, then the viewer's drafts, their other pull
 * requests, and issues assigned to them, newest first. A fork's pull request has no branch here
 * to continue, so it shows only when a channel is already on it.
 */
export function pickBackUp(
	authored: GithubItem[],
	assigned: GithubItem[],
	on: (item: GithubItem) => Listing | undefined,
): Work[] {
	const ranked: { rank: number; work: Work }[] = [];
	for (const item of authored) {
		const channel = on(item);
		if (item.fork && !channel) continue;
		const draft = item.state === "draft";
		ranked.push({
			rank: channel ? 10 : draft ? 20 : 30,
			work: { item, channel, reason: draft ? "Your draft" : "Your pull request" },
		});
	}
	for (const item of assigned) {
		const channel = on(item);
		ranked.push({ rank: channel ? 10 : 50, work: { item, channel, reason: "Assigned to you" } });
	}
	return ranked.sort((a, b) =>
		a.rank - b.rank || b.work.item.updated.localeCompare(a.work.item.updated)
	).slice(0, ROWS).map(({ work }) => work);
}
