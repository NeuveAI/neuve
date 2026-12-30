import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

import type { Changes, GithubCheck, GithubPull } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://example.com" });
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, localStorage: window.localStorage, sessionStorage: window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });

/** What the chat's agent was asked, and how the host answers. */
let asked: { op: string; chat: number; text: string }[] = [];
let refuse = false;
/** The chats whose agent works, as the host knows it: from the moment it takes a request, before any page hears. */
const running = new Set<number>();
/** Lets the host take each request it was sent; until then it answers what else it is asked. */
const takes: (() => void)[] = [];
/** Everything already answered has been heard. */
const heard = () => new Promise<void>((resolve) => void setImmediate(resolve));
const errors: string[] = [];
mock.module("../src/host", () => ({
	host: {
		people: { owner: "octo" },
		subscribe: () => () => {},
		channel: async (_channel: string, request: (typeof asked)[number]) => {
			if (request.op === "info") return info(running.has(1), running.has(2));
			asked.push(request);
			await new Promise<void>((resolve) => void takes.push(resolve));
			if (refuse) throw new Error("Busy");
			running.add(request.chat);
		},
	},
}));
mock.module("@ace/ui", () => ({ toast: { error: (title: string) => void errors.push(title), dismiss() {} } }));
const { createRoot } = await import("react-dom/client");
const { publish } = await import("../src/details");
const { useAsked, useGit } = await import("../src/git");
const { enter } = await import("../src/hosted");

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const committed = { file: "a.ts", version: "1", adds: 1, dels: 0, binary: false, state: "committed" } as const;
const edited = { ...committed, file: "b.ts", state: "uncommitted" } as const;
const changes = (patch: Partial<Changes> = {}): Changes => ({ cwd: "/lane", base: BASE, head: HEAD, branch: "fix", files: [committed], ...patch });
const FAILED: GithubCheck = { name: "test", state: "failed" };
const pull = (patch: Partial<GithubPull> = {}): GithubPull => ({
	kind: "prs", number: 7, title: "Fix", url: "https://github.com/a/b/pull/7", state: "open", author: "octo",
	created: "", updated: "", labels: [], checks: [{ name: "test", state: "passed" }], sha: HEAD, ...patch,
});

type State = {
	changes?: Changes;
	pull?: GithubPull | null;
	user?: string;
	shared?: boolean;
	busy?: boolean;
	/** Whether the agent of chat 2 works. */
	other?: boolean;
	/** That agent has stopped, which a page showing another chat isn't told: its list of chats stays as it was. */
	unheard?: boolean;
	/** The chat that is shown, 1 unless given. */
	chat?: number;
};

let git: ReturnType<typeof useGit>;
let id = 0;
let root: ReturnType<typeof createRoot>;
const lists: Record<string, object> = {};
/** The same list while nothing in it changed, as the page keeps it. */
const info = (busy: boolean, other = false) => (lists[`${busy} ${other}`] ??= { chats: [{ id: 1, busy }, { id: 2, busy: other }] }) as never;

function Offered({ channel, user, state }: { channel: Listing; user: string; state: State }) {
	useAsked(channel, state.pull);
	git = useGit(channel, state.chat ?? 1, user);
	return null;
}

/** Draws a chat's Git actions in a channel nobody has asked anything of. */
function show(state: State = {}) {
	const channel = { id: `c${++id}`, owner: "owner" } as Listing;
	const started = new Set<number>();
	const draw = (state: State) => {
		for (const [chat, busy] of [[1, state.busy], [2, state.other]] as const) {
			if (busy) running.add(chat), started.add(chat);
			// The page hears of an end only after it heard of the start.
			else if (started.delete(chat)) running.delete(chat);
		}
		publish(channel.id, { info: info(!!state.busy, state.other || state.unheard), changes: state.changes, pull: state.pull, shared: state.shared ?? false });
		root.render(<Offered channel={{ ...channel, busy: running.size > 0 }} user={state.user ?? "owner"} state={state} />);
	};
	act(() => draw({ changes: changes(), pull: null, ...state }));
	return (patch: State) =>
		act(async () => {
			draw({ changes: changes(), pull: null, ...state, ...patch });
			await heard();
		});
}

/** Everything on offer: Create PR, the rest in order, then Fix. What is underway is in every view of the channel, and counted once. */
const all = () => [...new Map([git.create, ...git.actions, git.fix?.([FAILED])].flatMap((action) => action ? [[action.id, action]] : [])).values()];
/** What is on offer as a person reads it, with what is in each menu. */
const offered = () =>
	all().map(({ label, count, pending, menu }) =>
		`${label}${count ? ` ${count}` : ""}${pending ? "…" : ""}${menu ? ` (${menu.map((item) => item.label).join(", ")})` : ""}`
	);
/** Presses what `label` names twice, as a person who isn't sure the first press counted. */
const press = (label: string) =>
	act(async () => {
		for (let times = 0; times < 2; times++) {
			const pressed = all().flatMap((action) => [action, ...(action.menu ?? [])]).find((action) => action.label === label);
			await act(() => pressed?.onClick?.());
		}
		await heard();
		for (const take of takes.splice(0)) take();
		await heard();
	});

beforeEach(() => {
	asked = [];
	errors.length = 0;
	refuse = false;
	running.clear();
	takes.length = 0;
	root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

// Why: each action asks the agent to change a branch or a pull request, some of it for good. One offered at the
// wrong time asks for something the repository refuses or nobody meant, and one missing leaves a person without a way on.
test.each<[string, State, string[]]>([
	["changes and no pull request", {}, ["Create PR (Create draft PR)"]],
	["nothing changed", { changes: changes({ files: [] }) }, []],
	["a directory of new files alone", { changes: changes({ files: [], dirs: [{ dir: "x", files: 400 }] }) }, ["Create PR (Create draft PR)", "Commit"]],
	["no answer yet about a pull request", { pull: undefined }, []],
	["behind, uncommitted and unpushed", { changes: changes({ files: [committed, edited], behind: 2, ahead: 3 }) }, ["Create PR (Create draft PR)", "Rebase +2", "Commit", "Push 3"]],
	["an open pull request that is behind, with work to add", { changes: changes({ files: [edited], behind: 1, ahead: 1 }), pull: pull() }, ["Rebase +1", "Update PR", "Close PR", "Fix"]],
	["commits its pull request doesn't have", { pull: pull({ sha: BASE }) }, ["Update PR", "Close PR", "Fix"]],
	["changes requested", { pull: pull({ review: "changes" }) }, ["Address review", "Close PR", "Fix"]],
	["a review still required", { pull: pull({ review: "required" }) }, ["Close PR", "Fix"]],
	["failed checks", { pull: pull({ checks: [FAILED] }) }, ["Close PR", "Fix"]],
	["ready to merge, with a skipped check", { pull: pull({ review: "approved", checks: [{ name: "a", state: "passed" }, { name: "b", state: "skipped" }] }) }, ["Merge PR (Close PR)", "Fix"]],
	["a draft", { pull: pull({ state: "draft" }) }, ["Ready for review (Close PR)", "Fix"]],
	["someone else's draft", { pull: pull({ state: "draft", author: "ines" }) }, []],
	["someone else's open pull request", { pull: pull({ author: "ines" }) }, ["Merge PR (Close PR)"]],
	["a closed pull request", { pull: pull({ state: "closed" }) }, ["Create PR (Create draft PR)", "Fix"]],
	["a merged pull request at the same commit", { pull: pull({ state: "merged" }) }, ["Fix"]],
	["work after the pull request was merged", { pull: pull({ state: "merged", sha: BASE }) }, ["Create PR (Create draft PR)", "Fix"]],
	["a working agent", { busy: true, pull: pull() }, []],
	["a teammate without Agent access", { user: "ines" }, []],
	["a teammate with Agent access", { user: "ines", shared: true }, ["Create PR (Create draft PR)"]],
])("what is on offer: %s", (_, state, actions) => {
	show(state);
	expect(offered()).toEqual(actions);
});

// Why: a second request reaches a working agent as a change of mind, so everything waits for the first one.
test.each([
	["Commit", "Committing…", { changes: changes({ files: [edited] }) }],
	["Push", "Pushing…", { changes: changes({ ahead: 1 }) }],
	["Rebase", "Rebasing…", { changes: changes({ behind: 1 }) }],
	["Update PR", "Updating PR…", { pull: pull({ sha: BASE }) }],
	["Address review", "Addressing review…", { pull: pull({ review: "changes" }) }],
	["Ready for review", "Marking ready…", { pull: pull({ state: "draft" }) }],
	["Merge PR", "Merging…", { pull: pull() }],
	["Close PR", "Closing PR…", { pull: pull() }],
	["Fix", "Fixing checks…", { pull: pull({ checks: [FAILED] }) }],
] as [string, string, State][])("%s asks the agent once, then alone says it is underway until the agent stops", async (label, pending, state) => {
	const draw = show(state);
	const before = offered();
	await press(label);
	expect(asked).toMatchObject([{ op: "ask", chat: 1 }]);
	expect(offered()).toEqual([pending]);
	await draw({ busy: true });
	expect(offered()).toEqual([pending]);
	await draw({ busy: false });
	// GitHub settles a merge or a close after the agent stops.
	expect(offered()).toEqual(label === "Merge PR" || label === "Close PR" ? [pending] : before);
});

// Create PR is the one that leaves the others on offer until the agent starts.
test("Create PR asks once and is underway until the pull request exists", async () => {
	const draw = show({ changes: changes({ files: [edited] }) });
	await press("Create PR");
	expect(asked).toHaveLength(1);
	expect(offered()).toEqual(["Creating PR…", "Commit"]);
	await draw({ busy: true });
	expect(offered()).toEqual(["Creating PR…"]);
	await draw({ busy: true, pull: pull({ state: "draft" }) });
	await draw({ pull: pull({ state: "draft" }), changes: changes() });
	expect(offered()).toEqual(["Ready for review (Close PR)", "Fix"]);
});

test.each([["Commit", { changes: changes({ files: [edited] }) }], ["Fix", { pull: pull({ checks: [FAILED] }) }]] as [string, State][])("a refused %s gives its button back", async (label, state) => {
	refuse = true;
	show(state);
	const before = offered();
	await press(label);
	expect(errors[0]).toBe("Could not invoke agent");
	expect(offered()).toEqual(before);
});

// Why: an agent's chat on the work log says the checks failed too. Were its request timed by another chat, every
// action in the channel would wait for a run that never comes, or for one that ended while another chat was shown.
test("what was asked of one chat is underway until that chat's agent stops, whichever chat is shown", async () => {
	const draw = show({ pull: pull({ checks: [FAILED] }), chat: 2 });
	const before = offered();
	await press("Fix");
	expect(asked).toMatchObject([{ op: "ask", chat: 2 }]);
	for (const state of [{ busy: true, other: true }, { other: true }, { other: true, chat: 1 }]) {
		await draw(state);
		expect(offered()).toEqual(["Fixing checks…"]);
	}
	await draw({ unheard: true, chat: 1 });
	expect(offered()).toEqual(before);
});

// Why: the page may leave a channel before it hears that the agent started, and opens it again with what it knew then.
test.each([["has finished", false], ["still works", true]])("an action whose channel was left at once is right on coming back when the agent %s", async (_, works) => {
	const draw = show({ pull: pull({ checks: [FAILED] }) });
	const before = offered();
	await press("Fix");
	await act(async () => root.render(<Offered channel={{ id: "elsewhere", owner: "owner" } as Listing} user="owner" state={{}} />));
	if (!works) running.clear();
	await draw({});
	expect(offered()).toEqual(works ? ["Fixing checks…"] : before);
	await draw({ busy: works });
	await draw({ busy: false });
	expect(offered()).toEqual(before);
	expect(asked).toHaveLength(1);
});

// Last: nothing leaves a hosted service again.
test("a hosted service offers none", async () => {
	globalThis.fetch = (async () => new Response(null, { headers: { "x-neuve-hosted": "1", "x-neuve-user": "owner" } })) as unknown as typeof fetch;
	await enter(() => {});
	show({ changes: changes({ files: [edited] }), pull: pull({ checks: [FAILED] }) });
	expect(offered()).toEqual([]);
});
