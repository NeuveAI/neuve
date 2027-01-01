import { expect, test } from "bun:test";

import type { Plan } from "@ace/channel/protocol";
import type { Event } from "@ace/ui";

// The saved layout lives in the window's storage; both stores are maps here.
const store = () => {
	const values = new Map<string, string>();
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => void values.set(key, value),
		removeItem: (key: string) => void values.delete(key),
	};
};
Object.assign(globalThis, { sessionStorage: store(), localStorage: store() });

const { withCards } = await import("../src/review-card");
const { planCards } = await import("../src/plan-card");
const { frontChat, read, write } = await import("../src/layout/storage");
const Split = await import("@ace/split-tabs");
import type { Item } from "../src/transcript";

const plan = (patch: Partial<Plan>): Plan => ({
	id: "p1",
	hash: "a".repeat(64),
	call: "c1",
	title: "Retry failed exports",
	state: "draft",
	written: 0,
	...patch,
});

const reply = (key: string, call: string): Item => ({
	kind: "reply",
	key,
	at: 1000,
	model: "",
	text: "",
	tools: [{ call, name: "plan_write", args: {} }],
});
const message = (key: string): Item => ({ kind: "message", key, at: 0, author: "a", text: "", invoked: true });

function order(items: Item[], plans: Plan[]) {
	const events = items.map((item) => ({ uid: item.key }) as Event);
	return withCards(events, items, {}, planCards(plans, (name) => name), "t", false, true).map((event) => event.uid);
}

// Why: the card is the person's way to approve without opening the tab; under the wrong turn, or
// shown once per rewrite, it would point at a version the chat no longer shows.
test("a plan's card follows the turn whose call last wrote it, once", () => {
	const items = [message("m1"), reply("r1", "c1"), message("m2"), reply("r2", "c2"), message("m3")];
	expect(order(items, [plan({ call: "c2" })])).toEqual(["m1", "r1", "m2", "r2", "plan:p1", "m3"]);
	expect(order(items, [plan({ call: "c1" }), plan({ id: "p2", call: "c2" })]))
		.toEqual(["m1", "r1", "plan:p1", "m2", "r2", "plan:p2", "m3"]);
});

// Why: a plan's card sits under the day the plan was written, so an approval on a later day read as
// that day's when the card showed its clock alone.
test("a plan's card names the day of its approval unless the plan was written that day", () => {
	const written = new Date(2026, 5, 1, 10, 30).getTime();
	const approved = new Date(2026, 5, 2, 10, 41).getTime();
	const meta = (patch: Partial<Plan>) =>
		planCards([plan({ state: "approved", approved: { by: "ines", at: approved }, ...patch })], (name) => name).get("c1")!.meta;
	const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(approved);
	const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(approved);
	expect(meta({ written })).toContain(day);
	expect(meta({ written: approved })).toBe(`ines · ${clock}`);
});

// Why: a saved layout is parsed again on every launch, and one that dropped the Plan tab or the
// plan it shows would quietly lose the person's tab; one that kept a malformed id would show nothing.
test("a saved Plan tab and each chat's opened plan come back, and malformed values are dropped", () => {
	const api = Split.create(Split.initial("chat"));
	api.open({ tab: "tab-1" });
	api.open({ tab: "tab-2" });
	const state = api.get();
	write("ch", {
		state,
		meta: {
			"tab-1": { type: "plan", chat: 2, plan: "p7" },
			"tab-2": { type: "plan", chat: 3, plan: 7 } as never,
		},
		plans: { "2": "p7", "3": 7 as never },
	});
	const restored = read("ch");
	expect(restored.meta["tab-1"]).toEqual({ type: "plan", chat: 2, plan: "p7" });
	expect(restored.meta["tab-2"]).toEqual({ type: "plan", chat: 3 });
	expect(restored.plans).toEqual({ "2": "p7" });
});

// Why: a newer build saves kinds of tab this one doesn't have. Let through, one would have no icon
// or title to draw; refused whole, the layout would lose every other tab.
test("a saved tab of an unknown kind comes back blank in its place, and its neighbours come back whole", () => {
	const api = Split.create(Split.initial("chat"));
	for (const tab of ["tab-1", "tab-2", "tab-3"]) api.open({ tab });
	const state = api.get();
	write("newer", {
		state,
		meta: {
			"tab-1": { type: "plan", chat: 1, plan: "p1", name: "Mine" },
			"tab-2": { type: "work" },
			"tab-3": { type: "diff", chat: 1 },
		},
	});
	const key = "ace:channel-layout:newer";
	const saved = JSON.parse(sessionStorage.getItem(key)!);
	saved.tabs["tab-2"] = { type: "newer" };
	sessionStorage.setItem(key, JSON.stringify(saved));

	const restored = read("newer");
	expect(restored.meta).toEqual({
		chat: { type: "chat" },
		"tab-1": { type: "plan", chat: 1, plan: "p1", name: "Mine" },
		"tab-2": { type: "blank" },
		"tab-3": { type: "diff", chat: 1 },
	});
	expect(restored.state.panes).toEqual(state.panes);
});

// Why: Continue on the Dashboard rewrites the saved layout of a channel that isn't shown. A tab that opens
// by itself once would come back after the person closed it if what records that were left out.
test("a channel opened at its chat keeps everything else about its layout", () => {
	const api = Split.create(Split.initial("chat"));
	api.open({ tab: "tab-1" });
	const saved = {
		state: api.get(),
		meta: { chat: { type: "chat" }, "tab-1": { type: "agent-thread", chat: 7 } },
		diff: true,
		plans: { 1: "p1" },
		work: 3,
		reviews: { 1: "r1" },
		raised: ["r1"],
		canvases: { 1: "c1" },
		thread: 5,
	} satisfies Required<ReturnType<typeof read>>;
	write("continued", saved);
	const front = (state: typeof saved.state) => state.panes[0]!.active;
	expect(front(read("continued").state)).toBe("tab-1");

	frontChat("continued");
	const { state, ...rest } = read("continued");
	expect(front(state)).toBe("chat");
	expect({ ...rest, state: null }).toEqual({ ...saved, state: null });
});
