import { applyOps, type Panel, type PanelChange, type RequestedOp } from "@ace/channel/panel-change";
import type { Event } from "@ace/channel/protocol";
import { atom, createStore } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import { useMemo } from "react";

/** What a channel says of its canvases, kept here rather than in any one chat's transcript. */
export type PanelEvent = Extract<Event, { kind: "panel" | "panel-pointer" }>;
/** A change this window asked for and has not seen from the channel yet. */
export type Asked = Omit<PanelChange, "ops"> & { ops: RequestedOp[] };
export type Pointer = { author: string; part: string; at: number };
/** What the channel's tabs, menus and cards need of a canvas, which none of its changes alter. */
export type PanelFacts = Pick<Panel, "id" | "title" | "chat" | "call" | "made">;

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
	return changes.reduce((panel, change) => {
		try {
			const { state, ops } = applyOps(panel.state, change.ops);
			return ops.length ? { ...panel, state, changes: [...panel.changes, { ...change, ops }] } : panel;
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
export function usePointers(panel: string): Record<string, Pointer> {
	return useAtomValueRawSync(useMemo(() => atom((get) => get(pointers)[panel] ?? NONE), [panel]), { store });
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

/** Puts back what a change replaced, each value only while it is still what the change left. */
function inverse(change: PanelChange): RequestedOp[] {
	return change.ops.toReversed().map(({ path, was, now }) => ({
		path,
		...(was === undefined ? {} : { now: was }),
		if: now === undefined ? {} : { value: now },
	}));
}

/** Each change that is taken back, with the change that took it back. */
export function takenBack(changes: PanelChange[]): Map<string, PanelChange> {
	const taken = new Map<string, PanelChange>();
	for (const change of changes.toReversed()) {
		if (change.undoes && !taken.has(change.id)) taken.set(change.undoes, change);
	}
	return taken;
}

/** A change to ask for, and the words of the one it takes back or puts back. */
export type Step = Pick<Asked, "text" | "ops" | "undoes"> & { of: string };

const isAgent = (author: string) => author.startsWith("agent@");
const fits = (panel: Panel, ops: RequestedOp[]) => applyOps(panel.state, ops).ops.length > 0;

/** Takes back the latest change by `user` or an agent that still stands, never another person's. */
export function undoStep(panel: Panel, user: string): Step | undefined {
	const taken = takenBack(panel.changes);
	const change = panel.changes.findLast((change) =>
		!change.undoes && !taken.has(change.id) && (change.by === user || isAgent(change.by)) && fits(panel, inverse(change))
	);
	return change && { text: `Undid “${change.text}”`, ops: inverse(change), undoes: change.id, of: change.text };
}

/** Puts back what `user` last took back, until `user` or an agent changes something else. */
export function redoStep(panel: Panel, user: string): Step | undefined {
	const taken = takenBack(panel.changes);
	const made = new Map(panel.changes.map((change) => [change.id, change]));
	for (const change of panel.changes.toReversed()) {
		if (!change.undoes) {
			if (change.by === user || isAgent(change.by)) return;
			continue;
		}
		const of = made.get(change.undoes)!;
		if (of.undoes || change.by !== user || taken.has(change.id) || !fits(panel, inverse(change))) continue;
		return { text: `Put back “${of.text}”`, ops: inverse(change), undoes: change.id, of: of.text };
	}
}

/** Goes back to how the canvas was right after change `id`, or as it was made when no change has that id. */
export function backStep(panel: Panel, id: string): Omit<Step, "of"> | undefined {
	const index = panel.changes.findIndex((change) => change.id === id);
	const ops = panel.changes.slice(index + 1).toReversed().flatMap(inverse);
	if (JSON.stringify(applyOps(panel.state, ops).state) === JSON.stringify(panel.state)) return;
	const to = panel.changes[index];
	return { text: to ? `Went back to “${to.text}”` : "Went back to the start", ops };
}
