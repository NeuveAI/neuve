import { expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

import type { GithubPull } from "@ace/channel/protocol";

const { window } = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

type Update = { pull: GithubPull | null; error?: string };
const numbered = (number: number): Update => ({ pull: { number } as GithubPull });

const said: Record<string, Update> = { a: numbered(1), b: numbered(2) };
const open = new Set<{ branch: string; listener: (update: Update) => void }>();
let calls: string[] = [];
const host = {
	// Answers as the watch opens, so the first value lands while the view is still subscribing.
	watchPull(_repo: string, branch: string, listener: (update: Update) => void) {
		const watch = { branch, listener };
		calls.push("open " + branch);
		open.add(watch);
		listener(said[branch]!);
		return () => {
			calls.push("close " + branch);
			open.delete(watch);
		};
	},
};
const tell = (branch: string, update: Update) =>
	act(() => {
		said[branch] = update;
		for (const watch of open) if (watch.branch === branch) watch.listener(update);
	});
const taken = () => {
	const made = calls;
	calls = [];
	return made;
};
mock.module("../src/host", () => ({ host }));
mock.module("../src/hosted", () => ({ hosted: false }));
mock.module("@ace/ui", () => ({ toast: { error() {} } }));
const { createRoot } = await import("react-dom/client");
const { usePull } = await import("../src/pull");

function View({ branch }: { branch: string }) {
	const pull = usePull("repo", branch);
	return <i>{pull ? "#" + pull.number : String(pull)}</i>;
}

// Why: the host's watch opens and closes with the atom's subscribers. A watch per view would read
// GitHub again for each, one left open would never stop reading, and a value lost between views
// would blank a pull request already known.
test("views of a branch share one watch, and its last pull request outlives them", () => {
	const root = createRoot(document.body);
	const show = (...branches: string[]) =>
		act(() => root.render(branches.map((branch, index) => <View key={index} branch={branch} />)));
	const shown = () => document.body.textContent;
	const focus = () => act(() => void window.dispatchEvent(new window.Event("focus")));

	show("a", "a");
	expect(taken()).toEqual(["open a"]);
	expect(shown()).toBe("#1#1");
	tell("a", numbered(3));
	expect(shown()).toBe("#3#3");
	tell("a", { pull: null, error: "offline" });
	expect(shown()).toBe("#3#3");

	focus();
	expect(taken()).toEqual(["open a", "close a"]);
	show("a");
	expect(taken()).toEqual([]);

	show("b");
	expect(taken()).toEqual(["close a", "open b"]);
	expect(shown()).toBe("#2");
	// The host's answer for this branch is still the failed read, so only the kept value can show.
	show("a");
	expect(taken()).toEqual(["close b", "open a"]);
	expect(shown()).toBe("#3");
	tell("a", { pull: null });
	expect(shown()).toBe("null");

	act(() => root.unmount());
	expect(taken()).toEqual(["close a"]);
	focus();
	expect(taken()).toEqual([]);
});
