import { useSyncExternalStore } from "react";

import type {
	Build,
	ChannelPermissions,
	Changes,
	GithubPull,
	Plan,
	PlanComment,
	WorkMessage,
} from "@ace/channel/protocol";
import type { ChannelInfo } from "@ace/host/protocol";

import type { ShownReviews } from "./review-card";
import type { Item } from "./transcript";

/** A git or pull request action the chat's agent was asked to take. */
export type Ask =
	| "create"
	| "commit"
	| "push"
	| "update"
	| "rebase"
	| "review"
	| "ready"
	| "merge"
	| "close"
	| "fix";

/** A step in chat `chat`: its call, and the entry that made it. */
export type ShownStep = { chat: number; entry: number; call: string };

/** What an open channel's views know, shared with its details sidebar outside their tree. */
export type Details = {
	info?: ChannelInfo;
	changes?: Changes;
	/** The chat branch's newest pull request; `null` once read and none exists. */
	pull?: GithubPull | null;
	/**
	 * What a chat's agent was asked to do and hasn't finished; `null` once it has. By the time `took`
	 * resolves, the host has the request and reports the chat busy with it.
	 */
	asked?: { what: Ask; chat: number; took: Promise<unknown> } | null;
	items?: Item[];
	/** The turn the shown chat's newest input started. */
	turn?: number;
	/** Whether the shown chat runs, as of `items`; `info` says it on its own, sooner or later. */
	busy?: boolean;
	/** Whether teammates may invoke agents, as the chat's watch reports it. */
	shared?: boolean;
	/** Whether the watch follows sharing changes; older hosts report only a snapshot. */
	sharedLive?: boolean;
	desktop?: boolean;
	desktopLive?: boolean;
	permissions?: ChannelPermissions;
	/** Whether the watch reports permissions; older hosts can't set them. */
	permissionsLive?: boolean;
	/** Whether the channel's tools run inside its sandbox rather than on its host. */
	isolated?: boolean;
	/** Shows the chat's Diff tab, opening one when none is open, at `file` when it changed. */
	diff?: (file?: string) => void;
	/** The shown chat's plans, oldest first, once its transcript has loaded. */
	plans?: { chat: number; list: Plan[] };
	/**
	 * The comments on the shown chat's plans, oldest first, once its transcript has loaded, and every
	 * submission that sent some of them, as the channel's events showed it.
	 */
	planComments?: { chat: number; list: PlanComment[]; sends?: number[] };
	/** The shown chat's reviews a Review tab opens for, once its transcript has loaded. */
	reviews?: { chat: number } & ShownReviews;
	/** Shows the chat's Plan tab, opening one beside the chat when none is open, at plan `id`. */
	plan?: (id?: string) => void;
	/** The channel's builds, their agents' failed runs and the agent thread, once a chat's transcript has loaded. */
	builds?: { list: Build[]; failures: WorkMessage[]; thread?: number };
	/** When the newest message by someone else in the agent thread was sent, once it has loaded. */
	heard?: number;
	/** Shows a live canvas's tab, opening it beside the chat when it is not open. */
	canvas?: (id: string) => void;
	/** Shows the channel's Work log tab, opening one when none is open, at agent chat `chat`. */
	work?: (chat?: number) => void;
	/** Shows a step: in the Chat tab, or on the Work log when another chat holds it. */
	step?: (step: ShownStep) => void;
	/** The step its chat should bring into view, on the Work log when `beside`; `null` once the person has moved on. */
	target?: ShownStep & { beside: boolean } | null;
	/** A file the chat's Diff should show once its changes list it; `null` once shown. */
	reveal?: { chat: number; file: string; key: number } | null;
};

const EMPTY: Details = {};
const values = new Map<string, Details>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

/**
 * Undefined fields keep their last known value, so a channel opened again shows what it showed
 * before and its fresh reads replace that in place instead of the sidebar emptying and refilling.
 */
export function publish(channel: string, patch: Details) {
	const next = { ...values.get(channel) };
	for (const [key, value] of Object.entries(patch)) {
		if (value !== undefined) Object.assign(next, { [key]: value });
	}
	values.set(channel, next);
	for (const listener of listeners) listener();
}

/** Drops the tab openers and the step they sought, which only work while the channel's tabs are mounted. */
export function forget(channel: string) {
	const { diff: _, plan: __, work: ___, canvas: ____, step: _____, target: ______, ...rest } = values.get(channel) || {};
	values.set(channel, rest);
	for (const listener of listeners) listener();
}

export function useDetails(channel: string): Details {
	return useSyncExternalStore(subscribe, () => values.get(channel) || EMPTY);
}

/** One of the channel's details, for a part that should draw only when that one changes. */
export function useDetail<Key extends keyof Details>(channel: string, key: Key): Details[Key] {
	return useSyncExternalStore(subscribe, () => values.get(channel)?.[key]);
}

/** The id of the chat's newest plan, once the chat's transcript has loaded and it has one. */
export function useNewestPlan(channel: string, chat: number): string | undefined {
	return useSyncExternalStore(subscribe, () => {
		const plans = values.get(channel)?.plans;
		return plans?.chat === chat ? plans.list.at(-1)?.id : undefined;
	});
}

/** The chat's reviews a Review tab opens for, undefined until the chat's transcript has loaded. */
export function useShownReviews(channel: string, chat: number): ShownReviews | undefined {
	return useSyncExternalStore(subscribe, () => {
		const reviews = values.get(channel)?.reviews;
		return reviews?.chat === chat ? reviews : undefined;
	});
}
