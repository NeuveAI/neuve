// Why: the navigation and a folded group show this count in place of the rows it stands for, so it must agree with what each row says.
import { expect, test } from "bun:test";

import { channelsNeedPerson, countNeedingPerson, needOf, type SidebarRow } from "../src";

const row = (uid: string, patch: Partial<SidebarRow> = {}): SidebarRow => ({
	uid, name: uid, kind: "session", lifecycle: "live", mine: true, member: true, connection: "idle", agent: "idle",
	createdAt: 0, lastActivityAt: 0, unreadCount: 0, mentionCount: 0, online: [], ...patch,
});
const everything = { waiting: true, failed: true, plans: { ready: true, humanRequired: 2, draft: true } } satisfies Partial<SidebarRow>;

test("a channel counts once, however much it asks for, and never while archived", () => {
	const rows = [
		row("quiet"),
		row("everything", everything),
		row("failed", { failed: true }),
		row("units", { plans: { ready: false, humanRequired: 1 } }),
		row("ready", { plans: { ready: true, humanRequired: 0 } }),
		row("none", { plans: { ready: false, humanRequired: 0 } }),
		row("draft", { plans: { ready: false, humanRequired: 0, draft: true } }),
		row("archived", { ...everything, lifecycle: "archived" }),
	];
	expect(countNeedingPerson(rows)).toBe(5);
	expect(rows.map((each) => needOf(each))).toEqual([
		undefined, "Waiting on you", "A run you started failed", "1 unit needs a person", "Pull request ready to merge", undefined, "Plan ready", undefined,
	]);
});

// Why: a person sent to a channel nobody can act in finds nothing to do there, but a stopped one can be started again.
test("a channel that is offline, starting or stopping needs nobody, whatever waits in it, and a stopped one still does", () => {
	const states: Partial<SidebarRow>[] = [{ connection: "offline" }, { connection: "starting" }, { connection: "stopping" }, { stopped: true }];
	expect(states.map((patch) => needOf(row("state", { ...everything, ...patch })))).toEqual([undefined, undefined, undefined, "Waiting on you"]);
});

// Why: units and a pull request in a teammate's channel are the teammate's to settle; an answer to your own run is yours anywhere.
test("in a teammate's channel only what asks you by name counts", () => {
	const theirs = (patch: Partial<SidebarRow>) => needOf(row("theirs", { ...patch, mine: false }));
	expect(theirs({ plans: { ready: true, humanRequired: 2 } })).toBeUndefined();
	expect([theirs({ waiting: true }), theirs({ failed: true })]).toEqual(["Waiting on you", "A run you started failed"]);
});

test("the open channel counts only for what opening it does not answer", () => {
	expect(countNeedingPerson([row("open", { waiting: true, failed: true })], "open")).toBe(0);
	expect(countNeedingPerson([row("open", { waiting: true, plans: { ready: true, humanRequired: 0 } })], "open")).toBe(1);
	expect(countNeedingPerson([row("open", { plans: { ready: false, humanRequired: 0, draft: true } })], "open")).toBe(1);
});

test("the words agree with the number", () => {
	expect([1, 2].map(channelsNeedPerson)).toEqual(["1 needs a person", "2 need a person"]);
});
