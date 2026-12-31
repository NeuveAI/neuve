import type { SidebarRow } from "@ace/ui";
import type { Listing } from "@ace/host/protocol";

import type { Attention } from "./attention";
import { placement } from "./placement";
import { awaiting } from "./work";

/**
 * What a channel wants of this person, for the channel list, the Dashboard and the command palette alike:
 * an answer, to a run they started or to an agent of one of its plans, or a look at a run of theirs that failed.
 */
export function wants({ plans }: Listing, attention: Attention | undefined): { waiting: boolean; failed: boolean } {
	return { waiting: attention?.mark === "question" || !!plans?.waiting, failed: attention?.mark === "failed" };
}

/** A channel as its row shows it to `user` on `host`, with who is `online` in it. */
export function row(
	channel: Listing,
	user: string,
	host: string,
	online: SidebarRow["online"],
	attention?: Attention,
): SidebarRow {
	const { waiting, failed } = wants(channel, attention);
	const { plans } = channel;
	const draft = awaiting(channel, user).length > 0;
	const place = placement(channel);
	// A host's channels are all its owner's, so this is also the host's owner-only check.
	const own = channel.owner === user && channel.host === host;
	return {
		uid: channel.id,
		kind: "session",
		name: channel.name,
		summary: channel.summary,
		createdAt: Math.floor(channel.created / 1000),
		lifecycle: channel.state === "archived" ? "archived" : "live",
		cloud: place.kind === "cloud",
		hosted: place.kind === "hosted",
		mine: channel.owner === user,
		member: true,
		capabilities: {
			rename: channel.owner === user && channel.state !== "offline",
			archive: own,
			delete: own,
			// A cloud compute channel's lanes are in its container, out of the host's reach.
			fork: own && !channel.compute,
			move: own && channel.state !== "archived" && !channel.compute,
			// The applicable action follows the transition's end, so none is offered during it.
			compute: own && !!channel.compute && !channel.computing,
		},
		connection: channel.computing
			?? (channel.state === "running" ? "connected" : channel.state === "offline" ? "offline" : "idle"),
		host: channel.host,
		stopped: place.kind === "cloud" && place.stopped,
		// A run waiting on a question is still busy, but the row should show it waiting on them.
		agent: channel.state === "running" && channel.busy && !waiting ? "thinking" : "idle",
		...(plans?.ready || plans?.humanRequired || draft
			? { plans: { ready: !!plans?.ready, humanRequired: plans?.humanRequired ?? 0, draft } }
			: {}),
		unreadCount: attention?.unread ? 1 : 0,
		waiting,
		failed,
		mentionCount: attention?.mentions || 0,
		lastActivityAt: Math.floor((channel.active || channel.created) / 1000),
		online,
	};
}
