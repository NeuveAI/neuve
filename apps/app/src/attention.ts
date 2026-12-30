import { useEffect, useMemo, useSyncExternalStore } from "react";

import { type LayoutEdge, useLocalStorage } from "@ace/ui";
import type { RunEnd } from "@ace/channel/protocol";
import type { Listing, People } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { desktop } from "./desktop";
import { isFocused, subscribe } from "./focus";
import { host } from "./host";
import { unnamed } from "./hosted";

/**
 * Run ends and messages this person has seen or been told about, by channel, and how many mentions
 * of them each channel had when they last saw it (`heard`) or were told (`called`). Anything before
 * `since` predates this browser profile's first visit, so history never lights up; a question still
 * waiting is host state, not history, so it marks its channel however old. Profiles from before
 * mentions have no `heard`, and from before mention notices no `called`.
 */
type State = {
	since: number;
	seen: Record<string, number>;
	told: Record<string, number>;
	heard?: Record<string, number>;
	called?: Record<string, number>;
};

export type Outcome = Exclude<RunEnd["outcome"], "stopped" | "answered">;

/** A run this person invoked, or `message` for anything anyone else wrote since they last looked. */
export type Mark = Outcome | "message";

/** What a channel holds for this person since they last saw it. `unread` holds beside any `mark`, so a run of theirs hides no message. */
export type Attention = { mark?: Mark; unread: boolean; mentions: number };

const NOTICES: Record<Outcome, string> = {
	done: "Agent finished",
	failed: "Agent run failed",
	question: "Agent is waiting for your answer",
};

/** How long the window's edge stays lit for a moment; it fades by itself after. */
const LIT = 1800;

// Listings outlive the socket and refresh just after each connect, behind other updates, so mentions
// found that soon after one arrived while this person was away.
const CATCH_UP = 10_000;
let opened = host.status === "open" ? Date.now() : 0;
let caught = false;
host.subscribe(() => {
	if (host.status !== "open") opened = 0;
	if (host.status !== "open" || opened) return;
	opened = Date.now();
	caught = false;
});

const seenAt = (channel: Listing, state: State) =>
	Math.max(state.since, state.seen[channel.id] || 0);

/**
 * A stopped run was a participant's own doing, so it needs no attention. A question needs it until
 * the host hears an answer, whenever or wherever this person last looked.
 */
function pending(channel: Listing, user: string, state: State): Outcome | undefined {
	const { ran } = channel;
	if (!ran || ran.author !== user) return;
	if (ran.outcome === "stopped" || ran.outcome === "answered") return;
	if (ran.outcome === "question") return ran.outcome;
	if (ran.at <= seenAt(channel, state)) return;
	return ran.outcome;
}

/** A run a teammate asked for in this person's channel, which ran with their machine and key. */
function isTeammateRun(channel: Listing, user: string, state: State): boolean {
	const { ran } = channel;
	if (!ran || channel.owner !== user || ran.author === user) return false;
	if (ran.outcome !== "done" && ran.outcome !== "failed") return false;
	return ran.at > seenAt(channel, state);
}

/** Whether anyone else wrote here since this person last looked. */
function hasMessage(channel: Listing, user: string, state: State): boolean {
	const { said } = channel;
	return !!said && said.author !== user && said.at > seenAt(channel, state);
}

function mark(channel: Listing, user: string, state: State): Mark | undefined {
	return pending(channel, user, state) ?? (hasMessage(channel, user, state) ? "message" : undefined);
}

/** Every mention of any of this person's names the channel's host has counted. */
function mentioned(channel: Listing, names: string[]): number {
	return names.reduce((total, name) => total + (channel.mentions?.[name] || 0), 0);
}

/** A channel first met after `since` started after this profile did, so all its mentions are new. */
function baseline(channel: Listing, names: string[], state: State): number {
	return state.heard?.[channel.id]
		?? (channel.created > state.since ? 0 : mentioned(channel, names));
}

const times = (count: number) => count === 1 ? "Mentioned you" : `Mentioned you ${count} times`;

/** One notice for every mention that arrived while this person was away, so a reconnect never floods. */
function missed(found: { channel: Listing; count: number }[]): [string, string] {
	const [{ channel, count }] = found;
	if (found.length === 1) return [channel.name, `${times(count)} while you were away`];
	const list = found.map((value) => `${value.count} in ${value.channel.name}`).join(", ");
	return ["Mentions while you were away", list];
}

/**
 * Runs this person invoked that ended, or that wait on a question, while they were not watching the
 * channel, teammates' runs that ended in their channels, and new @mentions of `names` (lowercased
 * GitHub logins). Each lights the window's edge or sends one desktop notification, then marks its
 * row until they open it, or for a question until it is answered; mentions that arrived while Ace was closed or disconnected notify once
 * together. Others' messages mark the row too, without a notification.
 */
export function useAttention(
	channels: Listing[],
	user: string,
	names: string[],
	open: string | undefined,
	people: People,
) {
	const [state, setState] = useLocalStorage<State | null>(
		`ace:attention:${host.url}:${user}`,
		null,
	);
	const watching = useSyncExternalStore(subscribe, isFocused);
	const [pulse, setPulse] = useLocalAtom<LayoutEdge | undefined>(() => undefined);

	useEffect(() => {
		if (user && !state) setState({ since: Date.now(), seen: {}, told: {}, heard: {} });
	}, [user, state, setState]);

	useEffect(() => {
		if (!user || !state) return;
		const seen: Record<string, number> = {};
		const told: Record<string, number> = {};
		const heard: Record<string, number> = {};
		const called: Record<string, number> = {};
		const mentions: { channel: Listing; count: number }[] = [];
		// Until the person's GitHub login loads, every count reads zero and would re-tell old mentions.
		const named = names.length > 0;
		const away = named && !caught && Date.now() - opened < CATCH_UP;
		for (const channel of channels) {
			const { id, ran, said } = channel;
			const looking = watching && id === open;
			// Mentions are counts, not times, so each channel keeps the count it was last seen at.
			const count = looking ? mentioned(channel, names) : baseline(channel, names, state);
			if (state.heard?.[id] !== count) heard[id] = count;
			const total = mentioned(channel, names);
			const before = state.called?.[id] ?? baseline(channel, names, state);
			if (named && total !== before) called[id] = total;
			if (named && total > before && !looking) mentions.push({ channel, count: total - before });
			if (looking) {
				const last = Math.max(ran?.at || 0, said?.at || 0);
				if ((state.seen[id] || 0) < last) seen[id] = last;
				continue;
			}
			if (!ran) continue;
			const outcome = pending(channel, user, state);
			if (!outcome && !isTeammateRun(channel, user, state)) continue;
			// A question seen while it waited, or older than this profile, was already in front of them.
			if (ran.at <= Math.max(state.told[id] || 0, seenAt(channel, state))) continue;
			told[id] = ran.at;
			if (watching) setPulse(outcome === "question" ? "person" : ran.outcome === "failed" ? "failed" : "done");
			else if (outcome) desktop?.notify(channel.name, NOTICES[outcome]).catch(() => {});
			else {
				const who = people[ran.author] || unnamed(ran.author).split("@")[0];
				const failed = ran.outcome === "failed" ? ", and the run failed" : "";
				desktop?.notify(channel.name, `${who} used your agent${failed}`).catch(() => {});
			}
		}
		if (away && mentions.length) {
			caught = true;
			const [title, body] = missed(mentions);
			desktop?.notify(title, body).catch(() => {});
		} else if (mentions.length && watching) setPulse("person");
		else {
			for (const { channel, count } of mentions) {
				desktop?.notify(channel.name, times(count)).catch(() => {});
			}
		}
		const changes = [seen, told, heard, called].some((value) => Object.keys(value).length);
		if (!changes) return;
		setState((value) =>
			value && {
				...value,
				seen: { ...value.seen, ...seen },
				told: { ...value.told, ...told },
				heard: { ...value.heard, ...heard },
				called: { ...value.called, ...called },
			}
		);
	}, [channels, user, names, state, setState, watching, open, people]);

	useEffect(() => {
		if (!pulse) return;
		const timer = setTimeout(() => setPulse(undefined), LIT);
		return () => clearTimeout(timer);
	}, [pulse]);

	const attention = useMemo(() => {
		const found = new Map<string, Attention>();
		if (!state) return found;
		for (const channel of channels) {
			const value = mark(channel, user, state);
			const mentions = Math.max(0, mentioned(channel, names) - baseline(channel, names, state));
			const unread = value === "done" || hasMessage(channel, user, state);
			if (value || mentions) found.set(channel.id, { mark: value, unread, mentions });
		}
		return found;
	}, [channels, user, names, state]);

	/** When this person last saw a channel; undefined before this profile's first visit. */
	const seen = (channel: Listing) => state ? seenAt(channel, state) : undefined;

	return { attention, pulse, seen };
}
