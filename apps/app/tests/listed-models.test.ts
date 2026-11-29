import { expect, test } from "bun:test";

import { AccountStatus } from "@neuve/runtime/status";
import { listed } from "../src/listed-models";

const plan = (name: string, email?: string, kind: AccountStatus["kind"] = "chatgpt-subscription") =>
	AccountStatus.parse({
		name,
		kind,
		signIn: { state: "signed-in", ...(email ? { email } : {}) },
		limits: [],
		checkedAt: "2026-11-24T10:00:00Z",
	});
const names = (rows: { provider: string; name: string }[]) => rows.map(({ provider, name }) => `${provider} ${name}`);

// Why: one ChatGPT sign-in reached through two runtimes and the review route must list each model
// once, and a chat or new-channel pick stored on the hidden account must still show as picked.
test("one sign-in's accounts list each model once, and a pick on a folded account shows on its row", () => {
	const models = [
		{ provider: "openai", modelId: "gpt-6.1-sol", account: "chatgpt" },
		{ provider: "codex", modelId: "gpt-6.2-sol" },
		{ provider: "codex", modelId: "gpt-6.1-sol" },
		{ provider: "main", modelId: "gpt-6.2-sol" },
	];
	const accounts = [plan("chatgpt", "alex@example.com"), plan("codex", "alex@example.com"), plan("main")];
	const { rows, picked } = listed(models, "main/gpt-6.2-sol", accounts);
	expect(names(rows)).toEqual(["openai gpt-6.1-sol", "codex gpt-6.2-sol"]);
	expect(picked).toBe("codex/gpt-6.2-sol");
	expect(listed(models, "codex/gpt-6.1-sol", accounts).picked).toBe("openai/gpt-6.1-sol");
	expect(listed(models, "main/gpt-6.1-sol", accounts).picked).toBe("main/gpt-6.1-sol");
	expect(listed(models, "gone/gpt-6.1-sol", accounts).picked).toBe("gone/gpt-6.1-sol");
	expect(listed(models, "auto", accounts).picked).toBe("auto");
});

// Why: a person who really has two ChatGPT sign-ins, or API keys beside a plan, must still be
// able to pick each; folding them would bill or run on the one they did not choose.
test("a model on two sign-ins, or on API keys and a plan, is listed for each, named with its provider", () => {
	const models = [
		{ provider: "openai", modelId: "m" },
		{ provider: "key", modelId: "m" },
		{ provider: "other-key", modelId: "m" },
		{ provider: "codex", modelId: "m" },
		{ provider: "chatgpt", modelId: "m" },
		{ provider: "work", modelId: "m" },
	];
	const accounts = [
		plan("key", undefined, "openai-api-key"),
		plan("other-key", undefined, "openai-api-key"),
		plan("codex"),
		plan("chatgpt", "alex@example.com"),
		plan("work", "sam@example.com"),
	];
	const { rows, picked } = listed(models, "work/m", accounts);
	expect(names(rows)).toEqual([
		"openai m · openai",
		"key m · key",
		"other-key m · other-key",
		"codex m · codex",
		"work m · work",
	]);
	expect(picked).toBe("work/m");
	expect(listed(models, "chatgpt/m", accounts).picked).toBe("codex/m");
});

// Why: an account named like a built-in provider's id is listed under `account:<name>`, beside that
// provider's own row for the same model. Matched by provider, the built-in row would take the
// account's sign-in and fold the two into one, so the person would lose the row they added; and the
// picker must tell the two rows apart, naming the account as the person named it, never by the
// channel's route id.
test("an account named like a built-in provider keeps its own row, told apart from the provider's", () => {
	const models = [
		{ provider: "openai", modelId: "m" },
		{ provider: "account:openai", modelId: "m", account: "openai" },
	];
	const { rows } = listed(models, "auto", [plan("openai", "alex@example.com")]);
	expect(rows.map(({ provider, name }) => `${provider} ${name}`)).toEqual([
		"openai m · OpenAI",
		"account:openai m · ChatGPT · openai",
	]);
});
