import { expect, mock, test } from "bun:test";

import type { Build, BuildAgent, Chat, GithubPull, Plan, WorkMessage } from "@ace/channel/protocol";
import type { Event } from "@ace/ui";

// A card measures the second line it wraps; any width that grows with the text will do.
Object.assign(globalThis, {
	OffscreenCanvas: class {
		getContext() {
			return { font: "", measureText: (text: string) => ({ width: text.length * 8 }) };
		}
	},
});

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { apply } = await import("../src/transcript");
const { agentAuthor, agentAuthors, buildCards, mentionable, neuveMention, planDetails, readOnly, withNotes } = await import("../src/build-card");
const { terminalText } = await import("../../../packages/harness/src/chat-runtime/failure");
const { buildCardHeight } = await import("../../../packages/ui/src/components/requests/build");
const { toEvents } = await import("../src/timeline");
const { withCards } = await import("../src/review-card");
const { planCards } = await import("../src/plan-card");
import type { Item } from "../src/transcript";
type Transcript = Parameters<typeof apply>[0];

const HASH = "a".repeat(64);
const agent = (chat: number, patch: Partial<BuildAgent> = {}): BuildAgent => ({
	chat,
	role: "implementer",
	started: 0,
	state: "running",
	...patch,
});
const build = (patch: Partial<Build> = {}): Build => ({
	id: `1:${HASH}`,
	chat: 1,
	plan: { id: "p1", hash: HASH, title: "Retry failed exports", call: "c1" },
	approved: { by: "me", at: 0 },
	state: { kind: "started" },
	agents: [agent(2), agent(3, { role: "reviewer", by: 2 })],
	...patch,
});
const said = (from: number, to: number, text: string): WorkMessage => ({ build: `1:${HASH}`, from, to, at: 0, text });

const failed = (from: number, text: string): WorkMessage => ({
	...said(from, 1, text),
	kind: "agent-failure",
	failure: { role: "implementer", turn: "t1", at: 0, reason: "model_error", attempts: 1 },
	deliveries: [],
});

// Why: the event is the only way builds, failed runs and the agent thread reach the app; a fold that
// kept an older list would leave the card and the work log showing agents that have since changed. The
// agents' messages are read in the agent thread, so the work log and its New dot must not get them too.
test("each builds event replaces the channel's builds and failed runs, and leaves the agents' messages out", () => {
	let state = { builds: [], failures: [] } as unknown as Transcript;
	state = apply(state, { kind: "builds", chat: 1, builds: [build()], messages: [said(2, 3, "ready")] });
	state = apply(state, {
		kind: "builds",
		chat: 1,
		builds: [build({ state: { kind: "stopped", by: "me", at: 5 } })],
		messages: [said(2, 3, "ready"), failed(2, "Failed without an answer."), said(3, 2, "two things")],
		agentThread: 7,
	});
	expect(state.builds.map((value) => value.state.kind)).toEqual(["stopped"]);
	expect(state.failures.map((value) => value.text)).toEqual(["Failed without an answer."]);
	expect(state.agentThread).toBe(7);
});

// Why: a person must not write in an agent's chat wherever it is opened, and the composer must not
// show for it while `info` is still loading; any other chat keeps its composer.
test("a chat is read-only when its record or any build names it as an agent's", () => {
	const record = { id: 2, busy: false, build: { id: `1:${HASH}`, role: "implementer" } } as Chat;
	expect(readOnly(2, record, [])).toBe(true);
	expect(readOnly(2, undefined, [build()])).toBe(true);
	expect(readOnly(1, { id: 1, busy: false } as Chat, [build()])).toBe(false);
	expect(readOnly(4, undefined, [build()])).toBe(false);
});

// Why: a role is a fact of the build, never of a message's text; an author that is not one of the
// builds' agents, such as a subagent of the planning chat, must keep its own name.
test("an agent's author resolves to its role and part; the brief is drawn as Neuve's", () => {
	const scheduler = agent(4, { part: "scheduler", by: 2 });
	const agents = agentAuthors([build({ agents: [agent(2), agent(3, { role: "reviewer" }), scheduler] })]);
	const items: Item[] = [
		{
			kind: "message",
			key: "e1",
			entry: 1,
			at: 0,
			author: "unknown",
			text: "Build the approved plan.",
			invoked: true,
			system: { kind: "neuve:build:brief", build: `1:${HASH}` },
		},
		{ kind: "message", key: "e2", entry: 2, at: 0, author: agentAuthor(3), text: "Two things.", invoked: true },
		{ kind: "message", key: "e3", entry: 3, at: 0, author: agentAuthor(4), text: "Timer moved.", invoked: true },
		{ kind: "message", key: "e4", entry: 4, at: 0, author: "agent@9", text: "Done.", invoked: true },
		{ kind: "reply", key: "e5", entry: 5, at: 0, model: "m", text: "Fixed.", tools: [] },
	];
	const events = toEvents(
		items, "t", false, { text: "" }, {}, new Map(), {}, {}, {}, () => undefined, {}, new Set(), agents,
		{ author: agentAuthor(2), agent: agent(2) },
	) as Extract<Event, { type: "message" }>[];
	expect(events.map((event) => [event.sender.value, event.sender.display])).toEqual([
		["ace:agent", "Neuve"],
		["agent@3", "Reviewer"],
		["agent@4", "Implementer · scheduler"],
		["agent@9", "agent@9"],
		["agent@2", "Implementer"],
	]);
	// Every input to an agent asks it, so none is drawn with an @neuve.
	expect(events.slice(0, 3).map((event) => (event.content[0] as { text: string }).text))
		.toEqual(["Build the approved plan.", "Two things.", "Timer moved."]);
});

// Why: the card is how a person stops a build from the chat; under another turn, or in another
// chat's timeline, it would sit away from the plan it builds.
test("a build's card follows its plan's card, only in the planning chat", () => {
	const items: Item[] = [
		{ kind: "message", key: "m1", at: 0, author: "me", text: "", invoked: true },
		{ kind: "reply", key: "r1", at: 1000, model: "", text: "", tools: [{ call: "c1", name: "plan_write", args: {} }] },
		{ kind: "message", key: "m2", at: 2000, author: "me", text: "", invoked: true },
	];
	const plans = planCards([{ id: "p1", hash: HASH, call: "c1", title: "", state: "approved", written: 0 }], (name) => name);
	const order = (chat: number) =>
		withCards(
			items.map((item) => ({ uid: item.key }) as Event),
			items,
			{},
			plans,
			"t",
			false,
			true,
			buildCards([build()], chat, (name) => name),
		).map((event) => event.uid);
	expect(order(1)).toEqual(["m1", "r1", "plan:p1", `build:1:${HASH}`, "m2"]);
	expect(order(2)).toEqual(["m1", "r1", "plan:p1", "m2"]);
	// A start still under way, or a plan delivered to agents already building, draws no card.
	for (const state of [{ kind: "starting" }, { kind: "delivered", to: "x" }] as const) {
		expect(buildCards([build({ state, agents: [] })], 1, (name) => name).size).toBe(0);
	}
});

// Why: the card is where a person sees that an agent gave up, so a failed agent's line must say why in
// place of its stale caption, and must go back to its caption once a later turn clears the failure.
test("a failed agent's line says why it stopped until a later turn clears the failure", () => {
	const failure = { role: "implementer", turn: "t1", at: 0, reason: "retry-budget-exhausted", attempts: 6 } as const;
	const line = (patch: Partial<BuildAgent>) =>
		buildCards([build({ agents: [agent(2, { caption: "Editing retry.ts", ...patch })] })], 1, (name) => name)
			.get("c1")!.agents[0]!;
	expect(line({ state: "failed", failure })).toMatchObject({ state: "failed", caption: "Failed after 6 attempts" });
	expect(line({ state: "failed", failure: { ...failure, reason: "ambiguous-tool-effect", attempts: 1 } }).caption)
		.toBe("Stopped: a tool may have run without a recorded result");
	expect(line({ state: "failed", failure: { ...failure, reason: "model_error", attempts: 1 } }).caption)
		.toBe("Failed without an answer");
	expect(line({ state: "running" }).caption).toBe("Editing retry.ts");
});

const ran = (at: number, patch: Partial<Item> = {}) => ({ kind: "reply", key: `e${at}`, turn: at, at, model: "", text: "", tools: [], ...patch }) as Item;
const failedAt = (...times: number[]) => times.map((at) => ({ ...failed(2, "Failed. Decide what to do next."), at }));

// Why: a person reads in an agent's work when it started, what it landed and how a run ended, where each happened. One
// from before the first turn that is loaded would otherwise stand over a turn it had nothing to do with.
test("the work log says what happened to an agent's work where it happened", () => {
	const landed = agent(2, { started: 1, landed: { head: "3f2a91c04b7d", at: 35 } });
	const drawn = (older: boolean, of = landed) =>
		withNotes([ran(10), ran(30)], of, "export-units", failedAt(5, 20, 40), older).map((item) => item.kind === "reply" && item.text || item.key);
	const later = ["e10", "Failed without an answer", "e30", "Landed 3f2a91c on export-units", "Failed without an answer"];
	expect(drawn(false)).toEqual(["Started", "Failed without an answer", ...later]);
	expect(drawn(true)).toEqual(later);
	// One that waits for a place has not started.
	expect(withNotes([], agent(2, { state: "queued" }), undefined, [], false)).toEqual([]);
});

// Why: no one can write in an agent's own chat, so its own row for a failure, which asks for another message, must not
// stand beside the channel's. The reason in it, such as a rate limit, is told nowhere else. A run the channel says
// nothing of keeps its row, or its failure would show nowhere.
test("one failed run is one row on the work log, with the reason its provider gave, and what the agent did before it stays", () => {
	const items = [ran(1, { error: "Stopped short." }), ran(4, { text: "Went on." }), ran(10, { error: "Rate limited." }), ran(20, { text: "Half done.", error: "Overloaded." }), ran(30, { text: "Done." }), ran(40, { error: terminalText({ _tag: "TurnFailed" } as Parameters<typeof terminalText>[0]) })];
	const drawn = withNotes(items, undefined, undefined, failedAt(5, 11, 21, 41), false);
	expect(drawn.map((item) => item.kind === "reply" && [item.text, item.error ?? item.detail])).toEqual([
		["", "Stopped short."],
		["Went on.", undefined],
		["Failed without an answer", undefined],
		["Failed without an answer", "Rate limited."],
		["Half done.", undefined],
		["Failed without an answer", "Overloaded."],
		["Done.", undefined],
		["Failed without an answer", undefined],
	]);
});

// Why: a provider's error is often tried again. Each try would read as a run that failed, and one that then went well as failed too.
test("a run that was tried again is one failed row if every try failed and none if one went well, and keeps what the tries wrote", () => {
	const tries = [ran(1, { turn: 1, error: "Overloaded." }), ran(2, { turn: 1, text: "Half done.", error: "Overloaded." })];
	const drawn = (last: Partial<Item>, failures: WorkMessage[]) =>
		withNotes([...tries, ran(3, { turn: 1, ...last })], undefined, undefined, failures, false).map((item) => item.kind === "reply" && [item.text, item.error ?? item.detail]);
	expect(drawn({ error: "Rate limited." }, failedAt(4))).toEqual([["Half done.", undefined], ["Failed without an answer", "Rate limited."]]);
	expect(drawn({ text: "Done." }, [])).toEqual([["Half done.", undefined], ["Done.", undefined]]);
});

// Why: a run that waits to try again is still going, and reads as failed. The one that failed before it stays failed.
test("a run shows no failed row while it may try again, and the one that failed before it keeps its own", () => {
	const drawn = withNotes([ran(1, { error: "Rate limited." }), ran(3, { text: "Half done.", error: "Overloaded." })], undefined, undefined, [], false, 3);
	expect(drawn.map((item) => item.kind === "reply" && [item.text, item.error])).toEqual([["", "Rate limited."], ["Half done.", undefined]]);
});

// Why: a person who stops a run that waits to try again would read that it failed as well.
test("a run a person stopped while it waited to try again says who stopped it, and not that it failed", () => {
	const drawn = withNotes([ran(1, { error: "Overloaded.", stopped: true, stopper: "owner" })], undefined, undefined, [], false);
	expect(drawn).toEqual([ran(1, { stopped: true, stopper: "owner" })]);
});

// Why: a person follows the agents' talk by who said what to whom. The chat that planned must read as
// Neuve, an answer must name the person it is for, and a name an agent only wrote must not look like
// the agent was asked.
test("the agent thread names each message's sender and whom it was to", () => {
	const builds = [build()];
	const message = (entry: number, author: string, text: string, patch: Partial<Item> = {}) =>
		({ kind: "message", key: `e${entry}`, entry, at: 0, author, text, invoked: false, ...patch }) as Item;
	const events = toEvents(
		[
			message(1, agentAuthor(1), "Build the plan.", { to: agentAuthor(2) }),
			message(2, agentAuthor(2), "Ready, ask @reviewer.", { to: agentAuthor(3) }),
			message(3, "ines@example.com", "@implementer @neuve what is left?", { agents: [2, 1] }),
			message(4, agentAuthor(2), "Only the docs.", { to: "ines@example.com" }),
			message(5, "ines@example.com", "Thanks, @neuve and @reviewer."),
		],
		"t", false, { text: "" }, { "ines@example.com": "ines" }, new Map(), {}, {}, {}, () => undefined, {}, new Map(),
		agentAuthors(builds), undefined, "", new Set([agentAuthor(1)]),
	) as Extract<Event, { type: "message" }>[];
	expect(events.map((event) => [event.sender.display, (event.sender as { credit?: string }).credit])).toEqual([
		["Neuve", "to Implementer"],
		["Implementer", "to Reviewer"],
		["ines", "to Implementer, Neuve"],
		["Implementer", "to ines"],
		["ines", undefined],
	]);
	const named = events.map((event) => (event.content[0] as { parts: { value: string }[] }).parts.map((part) => part.value));
	expect(named).toEqual([[], [], ["implementer", "neuve"], [], []]);
});

// Why: a question for Neuve goes to the chat whose plan was approved last, as the channel expects.
test("the agent thread's Neuve is the chat whose plan was approved last, with that chat's state", () => {
	const later = build({ id: `5:${HASH}`, chat: 5, approved: { by: "me", at: 9 } });
	const over = { ...later, agents: [agent(6, { state: "done" })] };
	const chats = [{ id: 1, busy: true }, { id: 5, busy: false }] as Chat[];
	expect(neuveMention([build(), later], chats, "")).toMatchObject({ name: "neuve", id: "5", agent: { state: "awaiting" } });
	expect(neuveMention([build(), over], chats, "")).toMatchObject({ id: "5", agent: { state: "done" } });
	expect(neuveMention([build()], chats, "")).toMatchObject({ id: "1", agent: { state: "running" } });
	expect(neuveMention([], chats, "")).toBeUndefined();
});

const SHA = "8".repeat(40);
const pull = (patch: Partial<GithubPull> = {}): GithubPull => ({
	kind: "prs",
	number: 12,
	title: "Retry failed exports",
	url: "https://github.com/o/r/pull/12",
	state: "open",
	author: "me",
	created: "",
	updated: "",
	labels: [],
	checks: [],
	sha: SHA,
	merge: "ready",
	...patch,
});
const planned = (patch: Partial<Build>, value: GithubPull) =>
	buildCards([build({ branch: "o/build-p1", ...patch })], 1, (author) => author, new Map([["o/build-p1", value]])).get("c1")!;

// Why: Merge is pinned to GitHub's head and goes only to a head the plan's reviewer reviewed, so the card offers it only while GitHub
// would merge that head, and never again once the build records the merge.
test("the card offers Merge only for a reviewed head GitHub would merge, until it is merged", () => {
	const reviewed = { review: { chat: 3, review: "r", phase: "finished" as const, head: SHA } };
	expect(planned(reviewed, pull()).mergeable).toBe(true);
	expect(planned({}, pull()).mergeable).toBe(false);
	expect(planned({ review: { ...reviewed.review, phase: "running" } }, pull()).mergeable).toBe(false);
	expect(planned(reviewed, pull({ sha: "9".repeat(40) })).mergeable).toBe(false);
	expect(planned(reviewed, pull({ state: "draft" })).mergeable).toBe(false);
	expect(planned(reviewed, pull({ merge: "blocked" })).mergeable).toBe(false);
	expect(planned(reviewed, pull({ sha: undefined })).mergeable).toBe(false);
	const merged = planned({ ...reviewed, merged: { number: 12, at: 0 } }, pull({ state: "merged" }));
	expect([merged.mergeable, merged.settled, merged.stoppable]).toEqual([false, "merged", false]);
});

// Why: a review covers one head; once the branch moves past it, its count no longer speaks for the
// pull request, and a desk link that isn't a review route must not become a link.
test("the card's review goes stale past its head and keeps only review routes as its desk", () => {
	const desk = `/review/${"a".repeat(64)}/cycles/01JD3Q5V8X2K7M9N4P6R1S0T3W/desk`;
	const review = { chat: 3, review: "r", phase: "finished" as const, head: SHA, humanRequired: 2, desk };
	expect(planned({ review }, pull()).review).toEqual({ phase: "finished", humanRequired: 2, desk, stale: false });
	expect(planned({ review }, pull({ sha: "9".repeat(40) })).review?.stale).toBe(true);
	expect(planned({ review: { ...review, desk: "https://elsewhere.example/desk" } }, pull()).review?.desk).toBeNull();
	expect(planned({ review: { ...review, phase: "stopped" } }, pull()).review).toBeUndefined();
});

const scoped = (patch: Partial<Build> = {}) =>
	build({
		agents: [agent(2, { part: "apps/api", caption: "Editing retry.ts" }), agent(3, { role: "reviewer" })],
		held: [{ part: "apps/web", needs: ["apps/api"] }],
		...patch,
	});
const card = (value: Build) => buildCards([value], 1, (name) => name).get("c1")!;

// Why: the card is where a person learns why an approved plan has no agents, so each blocked state must
// give the reason the CLI and the agent give, and must not blame hosted channels, which can run agents.
test("a plan that cannot start says why on its card", () => {
	const blocked = (reason: "shared" | "hosted") => card(build({ state: { kind: "unavailable", reason }, agents: [] }));
	expect(blocked("shared")).toMatchObject({
		state: "Not started",
		meta: "Agent access was on when this plan was approved.",
	});
	expect(blocked("hosted")).toMatchObject({ state: "Not started", meta: "This host cannot start plan agents." });
});

// Why: on a narrow card one truncated line hid the end of the reason. The timeline reserves a card's
// height before drawing it, so the wrapped line must be counted, and only on the card that wraps.
test("only the reason a plan has not started wraps on a narrow card", () => {
	const reason = card(build({ state: { kind: "unavailable", reason: "shared" }, agents: [] }));
	// Without agents, whose models and buttons go under each other on a narrow card.
	const grown = (view: typeof reason, narrow = 240) => buildCardHeight(view, narrow, true) - buildCardHeight(view, 560, true);
	expect(grown(reason)).toBeGreaterThan(0);
	expect(grown({ ...reason, wrap: false })).toBe(0);
	expect(grown(card(build({ state: { kind: "paused", reason: "shared" }, agents: [] })))).toBe(0);
	expect(grown(card(build({ state: { kind: "stopped", by: "a teammate with a long name", at: 0 }, agents: [] })), 340)).toBe(0);
});

// Why: a held start has no chat yet, and without its row a person cannot see that the plan still
// has work to start, nor why it has not; the agents keep their own rows and captions.
test("a held start is a row before the reviewer's that names what it needs", () => {
	expect(card(scoped()).agents.map(({ chat, name, caption, state }) => ({ chat, name, caption, state }))).toEqual([
		{ chat: 2, name: "Implementer · api", caption: "Editing retry.ts", state: "running" },
		{ chat: undefined, name: "Implementer · web", caption: "Needs api", state: "held" },
		{ chat: 3, name: "Reviewer", caption: undefined, state: "running" },
	]);
});

// Why: an agent is done when its branch is on the plan's branch, not when its turn ends.
test("an agent whose work landed reads landed, whatever its turn says", () => {
	const landed = { head: SHA, at: 0 };
	for (const state of ["running", "done"] as const) {
		expect(card(scoped({ agents: [agent(2, { part: "apps/api", state, landed })] })).agents[0]!.state).toBe("landed");
	}
});

// Why: a held start has no chat to write to or open, so it must not be offered as a mention.
test("a held start is not mentionable", () => {
	expect(mentionable([scoped()]).map((mention) => mention.id)).toEqual(["2", "3"]);
});

// Why: the timeline reserves the card's height before drawing it, so a row it left out would overlap. A held start has no
// model to put under its name on a narrow card.
test("the card's height counts a held start's row as an agent's, without a model's line", () => {
	const third = scoped({ agents: [...scoped().agents, agent(4, { part: "apps/web" })], held: [] });
	expect(buildCardHeight(card(scoped()), 560, true)).toBe(buildCardHeight(card(third), 560, true));
	expect(buildCardHeight(card(scoped()), 440, true)).toBeLessThan(buildCardHeight(card(third), 440, true));
});

// Why: the details are where a channel's plans are found again, so they say which one holds and open each.
test("the details list the newest plan first, say what became of each, and open it", () => {
	const plan = (id: string, state: Plan["state"]) => ({ id, state, title: `Plan ${id}`, hash: HASH, call: id, written: 0 });
	const opened: string[] = [];
	const rows = planDetails(
		[build({ plan: { id: "built", hash: HASH, title: "Plan built", call: "built" } })],
		new Map(),
		[plan("built", "replaced"), plan("first", "replaced"), plan("second", "approved"), plan("third", "draft")],
		(id) => opened.push(id),
	);
	expect(rows.map(({ title, note }) => [title, note])).toEqual([
		["Plan third", "Not approved yet"],
		["Plan second", undefined],
		["Plan first", "Replaced"],
		["Plan built", "Replaced"],
	]);
	for (const { open } of rows) open!();
	expect(opened).toEqual(["third", "second", "first", "built"]);
});
