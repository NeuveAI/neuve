import {expect, test} from "bun:test";
import {ExtensionRequestSchema as publicSchema, MUTATING, HOST_ONLY} from "../src/operations";
import {ExtensionRequestSchema} from "../src/operations-protocol";
import {PlanningStateSchema} from "../src/planning-protocol";

test("runtime and data-only operation exports share one strict schema", () => {
	expect(publicSchema).toBe(ExtensionRequestSchema);
	const valid = [
		{op: "review-origin"},
		{op: "review-origin-set", chat: 1, items: [{provider: "fixture", id: "opaque"}], forkedFrom: {channel: "parent", chat: 1}},
		{op: "planning-state", chat: 1},
		{op: "planning-reviewed", chat: 1, review: {reference: "records", base: "a".repeat(40), head: "b".repeat(40)}},
	];
	for (const value of valid) {
		expect(ExtensionRequestSchema.parse(value)).toMatchObject(value);
		expect(ExtensionRequestSchema.safeParse({...value, unexpected: true}).success).toBe(false);
	}
	expect([...MUTATING]).toEqual(["review-origin-set", "planning-reviewed"]);
	expect([...HOST_ONLY]).toEqual(["review-origin-set", "planning-reviewed"]);
});

test("a stored planning state with keys this build does not use still reads", () => {
	expect(PlanningStateSchema.parse({selection: null, review: null})).toEqual({review: null});
});
