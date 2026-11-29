import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "bun:test";
import { Fixture } from "./helpers";
import type { PlanningState } from "../src/planning";

let fixture: Fixture | undefined;
afterEach(async () => {
	await fixture?.dispose();
	fixture = undefined;
});

test("a review association survives close and reopen", async () => {
	fixture = await Fixture.create();
	expect(await fixture.request<PlanningState>({ op: "planning-state" })).toEqual({ review: null });
	const review = { reference: "records-cycle", base: "b".repeat(40), head: "c".repeat(40) };
	await fixture.request({ op: "planning-reviewed", chat: ROOT_CONVERSATION_ID, review });
	await fixture.restart();
	expect(await fixture.request<PlanningState>({ op: "planning-state" })).toEqual({ review });
});

test("planning tools are offered only with a planning reader", async () => {
	const tools: string[] = [];
	fixture = await Fixture.create({
		tool: (tool) => {
			tools.push(tool.name);
			return tool;
		},
	});
	expect(tools).toContain("neuve_review_branch");
	expect(tools.some((name) => name.startsWith("planning_"))).toBe(false);
});
