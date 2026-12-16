// Why: a compiled chat showed "router-test · endpoint:busy:58055a906fb394760b19" in its picker. A
// connected server must read as its model and server name everywhere, while the picked value keeps
// the full route so a chat still runs on the deployment that was tested.
import { expect, test } from "bun:test";

import { listed } from "@neuve/runtime/listed-models";

import { automaticName, decisionSource, pickerChoice, routeLabel, storedChoice } from "../src/route-label";

const busy = { provider: "endpoint:busy:58055a906fb394760b19", modelId: "router-test" };
const studio = { provider: "endpoint:studio:0a1b2c3d4e5f60718293", modelId: "router-test" };

test("a server's model reads as model and server, with the fingerprint only in its value", () => {
	const { rows } = listed([{ ...busy }, { provider: "openai", modelId: "router-test" }], "auto");
	const choices = rows.map(pickerChoice);
	expect(choices[0]).toEqual({ id: `${busy.provider}/router-test`, name: "router-test · busy", vendor: "busy" });
	expect(choices.map((choice) => choice.name).join(" ")).not.toContain("58055a906fb394760b19");
	expect(choices[1]!.name).toBe("router-test · openai");
});

test("one model on two servers stays apart", () => {
	const { rows } = listed([busy, studio], "auto");
	expect(rows.map(pickerChoice).map((choice) => choice.name)).toEqual(["router-test · busy", "router-test · studio"]);
});

test("a stored pick from an earlier setup of a server is named without its fingerprint", () => {
	const choice = storedChoice(`${busy.provider}/router-test`);
	expect(choice.id).toBe(`${busy.provider}/router-test`);
	expect(choice.name).toBe("router-test · busy (earlier setup)");
	expect(storedChoice("anthropic/claude-x").name).toBe("claude-x");
});

test("Automatic names the server it would run on", () => {
	expect(automaticName(busy)).toBe("Automatic (router-test · busy)");
	expect(automaticName()).toBe("Automatic");
	expect(routeLabel({ provider: "anthropic", modelId: "claude-x" })).toBe("claude-x");
});

test("a decision names its cause and the rule it came through", () => {
	expect(decisionSource({ source: "rule", rule: "Local recaps" })).toBe("Matched a rule · Local recaps");
	expect(decisionSource({ source: "hold", rule: "Local recaps" })).toBe("On hold · from Local recaps");
	expect(decisionSource({ source: "default" })).toBe("Default model");
});
