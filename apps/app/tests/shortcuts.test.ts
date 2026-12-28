// Why: one table says which keys run what. Command and Control must both work on every system, a
// keyboard that needs Shift for a digit must still reach it, and in the desktop app, whose own menu
// has the same keys, the page must run only the palette's or an action would run twice.
import { expect, mock, test } from "bun:test";

const load = async (desktop: object | undefined, hosted: boolean) => {
	mock.module("../src/desktop", () => ({ desktop }));
	mock.module("../src/hosted", () => ({ hosted }));
	const { pressed } = await import(`../src/shortcuts?${Boolean(desktop)}${hosted}`) as typeof import("../src/shortcuts");
	return (key: string, ...held: ("meta" | "ctrl" | "alt" | "shift")[]) =>
		pressed({
			key,
			metaKey: held.includes("meta"),
			ctrlKey: held.includes("ctrl"),
			altKey: held.includes("alt"),
			shiftKey: held.includes("shift"),
		} as KeyboardEvent);
};

test("Command and Control both run an action, and other held keys choose another or none", async () => {
	const press = await load(undefined, false);
	for (const mod of ["meta", "ctrl"] as const) {
		expect([press("k", mod), press("b", mod), press("B", mod, "shift"), press(",", mod), press("o", mod)])
			.toEqual(["palette", "nav-toggle", "channels-toggle", "settings", "project-open"]);
		expect([press("K", mod, "shift"), press("k", mod, "alt"), press("O", mod, "shift")]).toEqual([undefined, undefined, undefined]);
	}
	expect(press("k")).toBeUndefined();
	expect(press("1", "ctrl", "shift")).toBe("dashboard");
});

test("a hosted page leaves the browser its own key for opening a file", async () => {
	const press = await load(undefined, true);
	expect([press("o", "meta"), press("2", "meta")]).toEqual([undefined, "channels"]);
});

test("in the desktop app the page runs only the palette's key", async () => {
	const press = await load({}, false);
	expect(["k", "b", "o", ",", "1"].map((key) => press(key, "meta"))).toEqual(["palette", undefined, undefined, undefined, undefined]);
});
