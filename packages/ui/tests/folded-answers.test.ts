import { expect, test } from "bun:test";

import { compile } from "../src/lib/timeline";
import type { Event } from "../src/types";

const agent = (uid: string, at: number, content: unknown[]) => ({
	uid,
	created_at: at,
	type: "message",
	sender: { kind: "agent", value: "ace:agent" },
	content,
});
const tool = (id: string, more: object = {}) => ({ type: "tool", id, name: "bash", arguments: {}, status: "success", ...more });
const denied = { requests: [{ answer: "Denied by you", text: "Asked to run a command" }] };

// Why: a folded turn hides its steps, so its line is the only place a denial inside it shows. A
// request that ran nothing must not be counted as a tool call there.
test("a folded turn says what was answered inside it and counts only the calls that ran", () => {
	const turn = (...tools: unknown[]) => {
		const events = [agent("a1", 0, tools), agent("a2", 9, [{ type: "text", text: "Done." }])];
		return compile(events as unknown as Event[]).flatMap((item) => item.kind === "group" ? [item.turn!] : [])[0]!;
	};
	const asked = tool("r1", { ...denied, requestOnly: true });
	const mixed = turn(tool("t1", denied), asked, tool("t2"));
	expect([mixed.summary, mixed.answers]).toEqual(["Worked for 9 seconds, ran 2 tool calls", "2 denied by you"]);
	const only = turn(asked);
	expect([only.summary, only.answers]).toEqual(["", "1 denied by you"]);
});
