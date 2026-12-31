import * as Split from "@ace/split-tabs";
import { reviewPagePath } from "@ace/ui/review-link";

import { load, remove, save } from "../window-storage";

/** The Chat tab's uid; it can't be closed or renamed. */
export const CHAT = "chat";

const STORAGE = "ace:channel-layout";
const VERSION = 1;
const KINDS = new Set<Kind>(["blank", "chat", "plan", "diff", "terminal", "live", "review", "work", "agent-thread", "canvas", "requests"]);

/** Plan, Diff and Terminal tabs belong to the chat whose plan or lane they show. */
export type Content =
	& (
		| { type: "blank" }
		| { type: "chat" }
		// Without `plan` the tab follows the chat's newest plan.
		| { type: "plan"; chat: number; plan?: string }
		| { type: "diff"; chat: number }
		| { type: "terminal"; chat: number; terminal?: string }
		// A native window on this Mac, drawn live over the pane; `window` is its CGWindowID and
		// `app` the bundle ID that a relink looks for.
		| { type: "live"; window: number; app?: string }
		// Neuve's review app at an app-relative `/review/` route; none lists the channel's reviews.
		// `title` is the label the review app last gave the tab.
		| { type: "review"; path?: string; title?: string }
		// The channel's work log, last asked for at agent chat `chat`, which is `sought` until the tab has shown it.
		| { type: "work"; chat?: number; sought?: boolean }
		| { type: "canvas"; panel: string }
		// The thread the channel's agents and people talk in; its chat is kept so it loads on its own.
		| { type: "agent-thread"; chat: number }
		| { type: "requests" }
	)
	& { name?: string };

export type Kind = Content["type"];
export type Meta = Record<string, Content>;

/**
 * `diff` records that a Diff tab already opened for the chat's current changes, `plans` the
 * newest plan a Plan tab opened for, by chat, `work` how much of the work log was seen, once a
 * Work log tab opened, `thread` when the newest message seen in the agent thread was sent, once its
 * tab opened, and `reviews` the newest review a Review tab opened for, by chat; an empty
 * id marks a chat seen with no review, and `canvases` the newest canvas a tab opened for, by chat. `raised` lists the finished reviews waiting on a person that
 * the Review tab already came forward for.
 */
export type Planned = Record<string, string>;
type Layout = {
	state: Split.State;
	meta: Meta;
	diff: boolean;
	plans: Planned;
	work?: number;
	reviews: Planned;
	raised: string[];
	canvases: Planned;
	thread?: number;
};

type Saved = {
	version: typeof VERSION;
	state: Split.Data;
	tabs: Meta;
	diff?: boolean;
	plans?: Planned;
	work?: number;
	reviews?: Planned;
	raised?: string[];
	canvases?: Planned;
	thread?: number;
};

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function content(kind: Kind, chat: number): Content {
	if (kind === "diff" || kind === "terminal" || kind === "plan" || kind === "agent-thread") return { type: kind, chat };
	if (kind === "live" || kind === "canvas") return { type: "blank" };
	return { type: kind };
}

export function fallback(uid: string): Content {
	return uid === CHAT ? { type: "chat" } : { type: "blank" };
}

function clean(state: Split.State, meta?: unknown): Meta {
	const input = object(meta) ? meta : {};
	const next: Meta = {};
	for (const uid of state.tabs) {
		const value = input[uid];
		if (uid === CHAT || !object(value) || !KINDS.has(value.type as Kind)) {
			next[uid] = fallback(uid);
			continue;
		}
		if (value.type === "live") {
			next[uid] = Number.isInteger(value.window)
				? {
					type: "live",
					window: value.window as number,
					...(typeof value.app === "string" ? { app: value.app } : undefined),
					...(typeof value.name === "string" ? { name: value.name } : undefined),
				}
				: fallback(uid);
			continue;
		}
		if (value.type === "canvas") {
			const name = typeof value.name === "string" ? value.name.trim() : "";
			next[uid] = typeof value.panel === "string"
				? { type: "canvas", panel: value.panel, ...(name ? { name } : undefined) }
				: fallback(uid);
			continue;
		}
		if (value.type === "work") {
			const name = typeof value.name === "string" ? value.name.trim() : "";
			next[uid] = {
				type: "work",
				...(Number.isInteger(value.chat) && (value.chat as number) > 0
					? { chat: value.chat as number }
					: undefined),
				...(name ? { name } : undefined),
			};
			continue;
		}
		if (value.type === "review") {
			const path = typeof value.path === "string" ? reviewPagePath(value.path) : undefined;
			const title = typeof value.title === "string" ? value.title.trim().slice(0, 80) : "";
			const name = typeof value.name === "string" ? value.name.trim() : "";
			next[uid] = {
				type: "review",
				...(path ? { path } : undefined),
				...(title ? { title } : undefined),
				...(name ? { name } : undefined),
			};
			continue;
		}
		const chat = Number.isInteger(value.chat) && (value.chat as number) > 0
			? value.chat as number
			: 1;
		const name = typeof value.name === "string" ? value.name.trim() : "";
		const terminal = value.type === "terminal" && typeof value.terminal === "string"
			? value.terminal
			: undefined;
		const plan = value.type === "plan" && typeof value.plan === "string" ? value.plan : undefined;
		next[uid] = {
			...content(value.type as Kind, chat),
			...(name ? { name } : undefined),
			...(terminal ? { terminal } : undefined),
			...(plan ? { plan } : undefined),
		};
	}
	return next;
}

function amount(value: unknown): number | undefined {
	return Number.isInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function planned(value: unknown): Planned {
	return Object.fromEntries(
		Object.entries(object(value) ? value : {}).filter(([, id]) => typeof id === "string"),
	) as Planned;
}

export function read(id: string): Layout {
	const raw = load(`${STORAGE}:${id}`);
	if (raw) {
		try {
			const data = JSON.parse(raw) as Saved;
			const state = Split.restore(data.state);
			return {
				state,
				meta: clean(state, data.tabs),
				diff: data.diff === true,
				plans: planned(data.plans),
				work: amount(data.work),
				reviews: planned(data.reviews),
				raised: Array.isArray(data.raised) ? data.raised.filter((id) => typeof id === "string") : [],
				canvases: planned(data.canvases),
				thread: amount(data.thread),
			};
		} catch {
			remove(`${STORAGE}:${id}`);
		}
	}
	const state = Split.initial(CHAT);
	return { state, meta: clean(state), diff: false, plans: {}, reviews: {}, raised: [], canvases: {} };
}

/** Brings the Chat tab to the front of a channel that isn't shown, for when it opens next. */
export function frontChat(id: string) {
	const { state, meta, diff, plans, work, reviews, raised, canvases } = read(id);
	const api = Split.create(state);
	api.select({ tab: CHAT });
	write(id, api.get(), meta, diff, plans, work, reviews, raised, canvases);
}

export function write(
	id: string,
	state: Split.State,
	meta: Meta,
	diff: boolean,
	plans: Planned = {},
	work?: number,
	reviews: Planned = {},
	raised: string[] = [],
	canvases: Planned = {},
	thread?: number,
) {
	const data = {
		version: VERSION,
		state: Split.save(state),
		tabs: clean(state, meta),
		diff,
		plans,
		...(work === undefined ? {} : { work }),
		reviews,
		raised,
		canvases,
		...(thread === undefined ? {} : { thread }),
	} satisfies Saved;
	save(`${STORAGE}:${id}`, JSON.stringify(data));
}
