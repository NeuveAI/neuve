import { type Atom, atom, createStore } from "jotai";
import { useAtomValueRawSync } from "jotai/react";

import { host } from "./host";

/** Holds the host's facts for the whole page, whatever store a part's own Provider sets. */
const store = createStore();
const facts: { read: () => unknown; value: ReturnType<typeof atom<unknown>> }[] = [];

/** One thing the host tells Ace. Only the parts that read it draw again when it changes. */
function fact<Value>(read: () => Value): Atom<Value> {
	const value = atom<unknown>(read());
	facts.push({ read, value });
	return value as Atom<Value>;
}

export const statusFact = fact(() => host.status);
export const stalledFact = fact(() => host.stalled);
export const channelsFact = fact(() => host.channels);
export const projectsFact = fact(() => host.projects);
export const accountsFact = fact(() => host.accounts);
export const peopleFact = fact(() => host.people);
export const asksFact = fact(() => host.asks);
export const presenceFact = fact(() => host.presence);
export const settingsVersionFact = fact(() => host.settingsVersion);

/** Takes every fact from the host in one write, so a reader of several never sees half a change. */
const takeAll = atom(null, (_get, set) => {
	for (const { read, value } of facts) set(value, read());
});
host.subscribe(() => store.set(takeAll));

/**
 * Reads a host fact, or an atom derived from host facts. It reads in step with React's draw: a
 * change that lands between a part's first draw and its subscription is not missed.
 */
export function useHostFact<Value>(value: Atom<Value>): Value {
	return useAtomValueRawSync(value, { store });
}
