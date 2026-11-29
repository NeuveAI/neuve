import { expect, test } from "bun:test";

import { type Cause, modeChange, nextMode } from "../src/components/composer/mode-marker";

// Why: every change of mode other than the menu's goes through this rule. If a draft, a key or a
// recalled message moved the composer out of Plan, the next message would take the chat out of
// plan mode, and nothing on screen would say so.

type Mode = { id: string; mention?: string; kind?: "chat" | "terminal" };
// The app's modes for the owner, or a teammate the owner lets ask the agent.
const modes: Mode[] = [{ id: "chat" }, { id: "plan" }, { id: "ace", mention: "neuve" }];
// A teammate without access has Chat alone.
const blocked: Mode[] = [{ id: "chat" }];
const mentioning = (mode: Mode) => mode.mention === "neuve";
const causes: Record<string, Cause<Mode>> = {
	"a draft with the agent's mention": { kind: "draft", has: mentioning },
	"a draft without it": { kind: "draft", has: () => false },
	"a restored draft": { kind: "restore" },
	Escape: { kind: "escape", double: false },
	"a double Escape": { kind: "escape", double: true },
	"!": { kind: "bang" },
	"a recalled agent message": { kind: "recall", mode: "ace" },
	"a recalled Chat message": { kind: "recall", mode: "chat" },
	"a recalled message from before modes were stored": { kind: "recall" },
};

for (const [name, cause] of Object.entries(causes)) {
	test(`${name} never moves Plan`, () => {
		expect(nextMode(modes, "plan", cause)).toBe("plan");
	});
}

test("! never moves Plan, even where the composer has a terminal mode", () => {
	const terminal = [...modes, { id: "term", kind: "terminal" as const }];
	expect(nextMode(terminal, "plan", { kind: "bang" })).toBe("plan");
	expect(nextMode(terminal, "chat", { kind: "bang" })).toBe("term");
});

test("a recalled Plan message never moves the other modes into Plan", () => {
	expect(nextMode(modes, "chat", { kind: "recall", mode: "plan" })).toBe("chat");
	expect(nextMode(modes, "ace", { kind: "recall", mode: "plan" })).toBe("ace");
	expect(nextMode(blocked, "chat", { kind: "recall", mode: "plan" })).toBe("chat");
});

// Why: the saved draft is the channel's and the mode is each chat's. If a draft restored when a
// chat opens set the mode, one chat's draft would overwrite another chat's remembered mode.
test("a restored draft moves no mode", () => {
	for (const mode of ["chat", "ace"]) expect(nextMode(modes, mode, { kind: "restore" })).toBe(mode);
});

// Why: each draft, Escape, ! and recalled message must lead to exactly the mode pinned here.
test("drafts, Escape, ! and recalled messages move between Chat and the agent's mode", () => {
	expect(nextMode(modes, "chat", causes["a draft with the agent's mention"]!)).toBe("ace");
	expect(nextMode(modes, "ace", causes["a draft without it"]!)).toBe("chat");
	expect(nextMode(modes, "ace", causes["a draft with the agent's mention"]!)).toBe("ace");
	expect(nextMode(modes, "ace", causes.Escape!)).toBe("chat");
	expect(nextMode(modes, "chat", causes.Escape!)).toBe("chat");
	expect(nextMode(modes, "chat", causes["a double Escape"]!)).toBe("ace");
	expect(nextMode(modes, "chat", causes["!"]!)).toBe("chat");
	expect(nextMode(modes, "chat", causes["a recalled agent message"]!)).toBe("ace");
	expect(nextMode(modes, "ace", causes["a recalled Chat message"]!)).toBe("chat");
	expect(nextMode(modes, "ace", causes["a recalled message from before modes were stored"]!)).toBe("chat");
	expect(nextMode(blocked, "chat", causes["a draft with the agent's mention"]!)).toBe("chat");
});

// Why: only a menu choice is remembered, and a draft or Escape can move the mode without being
// remembered. A person who then picks that same mode in the menu must still be reported as having
// chosen it, or the choice is lost on reload: remembered agent's mode, Escape to Chat, Chat picked
// in the menu, and the chat reopens in the agent's mode.
test("a menu choice is reported as chosen, even when the mode does not change", () => {
	expect(modeChange(modes, "chat", { kind: "menu", mode: "chat" })).toEqual({ mode: "chat", chosen: true });
	expect(modeChange(modes, "chat", { kind: "menu", mode: "plan" })).toEqual({ mode: "plan", chosen: true });
	// Only the menu leaves Plan, and it is still a choice.
	expect(modeChange(modes, "plan", { kind: "menu", mode: "ace" })).toEqual({ mode: "ace", chosen: true });
});

test("every other cause is reported only when the mode moves, and never as chosen", () => {
	expect(modeChange(modes, "ace", causes.Escape!)).toEqual({ mode: "chat", chosen: false });
	expect(modeChange(modes, "chat", causes.Escape!)).toBeUndefined();
	expect(modeChange(modes, "chat", causes["a draft without it"]!)).toBeUndefined();
	expect(modeChange(modes, "plan", causes["a draft with the agent's mention"]!)).toBeUndefined();
	// A recall is judged from the mode before its text landed.
	expect(modeChange(modes, "chat", { kind: "recall", mode: "plan" }, "ace")).toEqual({ mode: "ace", chosen: false });
});
