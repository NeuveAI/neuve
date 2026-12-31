// Why: the navigation and a folded group show this count in place of the rows it stands for, so it must agree with what each row says.
import { expect, test } from "bun:test";

import { channelsNeedPerson, countNeedingPerson } from "../src";

type Row = Parameters<typeof countNeedingPerson>[0][number];
const row = (uid: string, patch: Partial<Row> = {}): Row => ({ uid, lifecycle: "running", ...patch });

test("a channel counts once, however much it asks for, and never while archived", () => {
	const rows = [
		row("quiet"),
		row("waiting", { waiting: true, failed: true, plans: { ready: true, humanRequired: 2 } }),
		row("failed", { failed: true }),
		row("units", { plans: { ready: false, humanRequired: 1 } }),
		row("ready", { plans: { ready: true, humanRequired: 0 } }),
		row("none", { plans: { ready: false, humanRequired: 0 } }),
		row("draft", { plans: { ready: false, humanRequired: 0, draft: true } }),
		row("archived", { lifecycle: "archived", waiting: true, plans: { ready: true, humanRequired: 1 } }),
	];
	expect(countNeedingPerson(rows)).toBe(5);
});

test("the open channel counts only for what opening it does not answer", () => {
	expect(countNeedingPerson([row("open", { waiting: true, failed: true })], "open")).toBe(0);
	expect(countNeedingPerson([row("open", { waiting: true, plans: { ready: true, humanRequired: 0 } })], "open")).toBe(1);
	expect(countNeedingPerson([row("open", { plans: { ready: false, humanRequired: 0, draft: true } })], "open")).toBe(1);
});

test("the words agree with the number", () => {
	expect([1, 2].map(channelsNeedPerson)).toEqual(["1 needs a person", "2 need a person"]);
});
