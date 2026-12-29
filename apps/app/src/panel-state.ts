import {
	applyChange,
	applyOps,
	difference,
	inverse,
	type Panel,
	type PanelChange,
	type RequestedChange,
	type RequestedOp,
	takenBack,
} from "@ace/channel/panel-change";
import { type Event, isAgent } from "@ace/channel/protocol";
import { randomId } from "@ace/ui/random-id";
import { atom, createStore } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import { useMemo } from "react";

import { useFresh } from "./fresh";

/** What a channel says of its canvases, kept here rather than in any one chat's transcript. */
export type PanelEvent = Extract<Event, { kind: "panel" | "panel-pointer" }>;
/** Keeps the suggestion with this id, or puts it back. */
export type Settles = { suggestion: string; keep: boolean };
/** A change this window asked for and has not seen from the channel yet. */
export type Asked = Omit<PanelChange, "ops"> & RequestedChange & { settles?: Settles };
export type Pointer = { author: string; part: string; at: number };
/** What the channel's tabs, menus and cards need of a canvas, which none of its changes alter. */
export type PanelFacts = Pick<Panel, "id" | "title" | "chat" | "call" | "made">;

/** Names this window to the others, so each hides only its own pointer. */
export const WINDOW = randomId();

/** Holds the canvases for the whole page, so every React root in it reads the same ones. */
const store = createStore();
/** Every canvas as last received, by channel and id. */
const received = atom<Record<string, Record<string, Panel>>>({});
const asked = atom<Record<string, Asked[]>>({});
/** Where each other window points, by canvas and window. */
const pointers = atom<Record<string, Record<string, Pointer>>>({});

/** Takes a canvas from the channel, with this window's changes it now holds no longer waiting. */
const take = atom(null, (_get, set, channel: string, panel: Panel) => {
	set(received, (all) => ({ ...all, [channel]: { ...all[channel], [panel.id]: panel } }));
	const recorded = new Set(panel.changes.map((change) => change.id));
	set(asked, (all) => {
		const waiting = all[panel.id];
		return waiting?.some(({ id }) => recorded.has(id))
			? { ...all, [panel.id]: waiting.filter(({ id }) => !recorded.has(id)) }
			: all;
	});
});

export function takePanelEvent(channel: string, event: PanelEvent) {
	if (event.kind === "panel") return store.set(take, channel, event.panel);
	const { panel, window, author, part } = event;
	store.set(pointers, (all) => {
		const { [window]: _, ...rest } = all[panel] ?? {};
		return { ...all, [panel]: part === undefined ? rest : { ...rest, [window]: { author, part, at: Date.now() } } };
	});
}

/** Shows a change in this window at once; it goes when the channel shows it, or through `drop`. */
export function askChange(panel: string, change: Asked): { drop: () => void } {
	const update = (next: (waiting: Asked[]) => Asked[]) =>
		store.set(asked, (all) => ({ ...all, [panel]: next(all[panel] ?? []) }));
	update((waiting) => [...waiting, change]);
	return { drop: () => update((waiting) => waiting.filter((value) => value !== change)) };
}

/** A canvas with `changes` made on top of what the channel holds; one that no longer fits shows nothing. */
export function withChanges(panel: Panel, changes: Asked[]): Panel {
	return changes.reduce((panel, { settles, ...change }) => {
		const { suggestion } = panel;
		if (settles && suggestion?.id !== settles.suggestion) return panel;
		try {
			const { ops, ...held } = applyChange(panel, settles?.keep ? { ops: suggestion?.ops } : change);
			if (!ops.length && !settles) return panel;
			return { ...panel, ...held, ...(settles && { suggestion: undefined }), changes: [...panel.changes, { ...change, ops }] };
		} catch {
			return panel;
		}
	}, panel);
}

export function usePanel(channel: string, id: string): Panel | undefined {
	return useAtomValueRawSync(
		useMemo(() =>
			atom((get) => {
				const panel = get(received)[channel]?.[id];
				return panel && withChanges(panel, get(asked)[id] ?? []);
			}), [channel, id]),
		{ store },
	);
}

const NONE: Record<string, Pointer> = {};
/** The other windows' pointers on a canvas, by window; one that stops reporting goes. */
export function usePointers(panel: string): [string, Pointer][] {
	const all = useAtomValueRawSync(useMemo(() => atom((get) => get(pointers)[panel] ?? NONE), [panel]), { store });
	return useFresh(all, (pointer) => pointer.at).filter(([window]) => window !== WINDOW);
}

/** The channel's canvases, oldest first. The same list until one is added, whatever changes inside them. */
export function usePanelFacts(channel: string): PanelFacts[] {
	const facts = useAtomValueRawSync(
		useMemo(() =>
			atom((get) =>
				JSON.stringify(
					Object.values(get(received)[channel] ?? {}).map(({ id, title, chat, call, made }) => ({ id, title, chat, call, made })),
				)
			), [channel]),
		{ store },
	);
	return useMemo(() => JSON.parse(facts) as PanelFacts[], [facts]);
}

/** The canvas's values as its open suggestion would leave them. */
export function suggestedState({ source, state, suggestion }: Panel): Panel["state"] {
	return suggestion ? applyOps({ source, state }, suggestion.ops).state : state;
}

/** A change to take back, the words that say so, and the words of the change a person sees undone or redone. */
export type Step = { text: string; undoes: string; of: string };

/** Whether `user` may take a change back: their own, one they kept, or an agent's. */
const owns = (user: string, { by, keptBy = by }: PanelChange) => keptBy === user || isAgent(keptBy);
const fits = (panel: Panel, { id }: PanelChange) => applyChange(panel, { undoes: id }).ops.length > 0;

/** Takes back the latest change `user` owns that still stands, never another person's. */
export function undoStep(panel: Panel, user: string): Step | undefined {
	const taken = takenBack(panel.changes);
	const change = panel.changes.findLast((change) =>
		!change.undoes && !taken.has(change.id) && owns(user, change) && fits(panel, change)
	);
	return change && { text: `Undid “${change.text}”`, undoes: change.id, of: change.text };
}

/** Puts back what `user` last took back, until they or an agent change something else. A line that changed nothing is no such change. */
export function redoStep(panel: Panel, user: string): Step | undefined {
	const taken = takenBack(panel.changes);
	const made = new Map(panel.changes.map((change) => [change.id, change]));
	for (const change of panel.changes.toReversed()) {
		if (!change.undoes) {
			if (change.ops.length && owns(user, change)) return;
			continue;
		}
		const of = made.get(change.undoes)!;
		if (of.undoes || change.by !== user || taken.has(change.id) || !fits(panel, change)) continue;
		return { text: `Put back “${of.text}”`, undoes: change.id, of: of.text };
	}
}

const WENT_BACK = "Went back to ";
/**
 * Goes back to how the canvas was right after change `id`, or as it was made when no change has that id.
 * A going back to a line that went back itself says where that line went.
 */
export function backStep(panel: Panel, id: string): { text: string; ops: RequestedOp[] } | undefined {
	const index = panel.changes.findIndex((change) => change.id === id);
	const { source, state } = applyOps(panel, panel.changes.slice(index + 1).toReversed().flatMap(inverse));
	const ops = difference({ source: panel.source, state: panel.state }, { source, state });
	if (!ops.length) return;
	const to = panel.changes[index];
	if (!to) return { text: `${WENT_BACK}the start`, ops };
	return { text: to.text.startsWith(WENT_BACK) ? to.text : `${WENT_BACK}“${to.text}”`, ops };
}
