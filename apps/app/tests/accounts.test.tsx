// Why: an account never checked must show no check time, such as one from 1970, and a weekly
// limit must not read as current once it has reset.
import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const dom = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	navigator: dom.window.navigator,
	HTMLElement: dom.window.HTMLElement,
	Node: dom.window.Node,
	customElements: dom.window.customElements,
	IS_REACT_ACT_ENVIRONMENT: true,
});

pageGlobals(window);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Accounts } = await import("../src/accounts");
const { accountFixtures } = await import("../src/accounts.fixtures");
import { AccountStatus } from "@neuve/runtime/status";

async function card(accounts: AccountStatus[]) {
	const element = document.body.appendChild(document.createElement("div"));
	const root = createRoot(element);
	await act(async () => root.render(<Accounts accounts={accounts} />));
	const text = element.textContent ?? "";
	await act(async () => root.unmount());
	element.remove();
	return text;
}

test("a never-checked account shows no check time", async () => {
	const text = await card(accountFixtures.unknown);
	expect(text).toContain("Not checked yet");
	expect(text).not.toContain("Checked");
});

test("an account whose saved status needs a newer build shows no check time", async () => {
	const text = await card(accountFixtures.needsNewerBuild);
	expect(text).toContain("Couldn’t check this account");
	expect(text).not.toContain("Checked");
});

test("an account whose check failed still shows when it was checked", async () => {
	expect(await card(accountFixtures.checkFailed)).toContain("Checked");
});

test("a limit whose reset has passed is not drawn, and a live one is", async () => {
	const text = await card(accountFixtures.resetPassed);
	expect(text).not.toContain("Weekly limit");
	expect(text).toContain("5-hour limit: 20% used · resets");
});

// Why: an account with no folder of its own must not read as signed in through "not this account".
// The card names where the sign-in comes from instead.
test("a sign-in from outside Claude Code's login names its source", async () => {
	const { accountDescription } = await import("@neuve/runtime/account-wording");
	const signedIn = { state: "signed-in", sourceMatchesAccount: false } as const;
	expect(
		accountDescription("claude-subscription", { ...signedIn, credentialSource: "environment" }),
	).toBe("Signed in through a credential from the environment, not a Claude Code login");
	expect(
		accountDescription("claude-subscription", { ...signedIn, credentialSource: "credential-helper" }),
	).toBe("Signed in through a credential helper, not a Claude Code login");
});

// Why: a provider names its plans in small letters, and a person reads them as names.
test("a plan's name starts with a capital", async () => {
	const { accountDescription } = await import("@neuve/runtime/account-wording");
	const signIn = { state: "signed-in", sourceMatchesAccount: true, plan: "max" } as const;
	expect(accountDescription("claude-subscription", signIn)).toBe("Signed in · Max");
});

// Why: one ChatGPT plan must not be listed once per runtime that reaches it.
test("accounts of one sign-in show as one row, and a different sign-in keeps its own", async () => {
	const chatgpt = (name: string, signIn: AccountStatus["signIn"], limits: AccountStatus["limits"] = []) =>
		AccountStatus.parse({ name, kind: "chatgpt-subscription", signIn, limits, checkedAt: "2026-11-24T10:00:00Z" });
	const resetsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
	const one = [
		chatgpt("chatgpt", { state: "signed-in", email: "alex@example.com" }),
		chatgpt("codex", { state: "signed-in" }, [{ window: "weekly", status: "allowed", utilization: 0.35, resetsAt }]),
	];
	const text = await card(one);
	expect(text.match(/ChatGPT/g)).toHaveLength(1);
	expect(text).toContain("Signed in as alex@example.com");
	expect(text).toContain("Weekly limit: 35% used");

	const two = await card([...one, chatgpt("work", { state: "signed-in", email: "sam@example.com" })]);
	expect(two).toContain("ChatGPT · chatgpt");
	expect(two).toContain("ChatGPT · work");
});

// Why: a ChatGPT account that OpenAI refused must not fold into the signed-in row, where its refusal
// never shows. An account that needs you to sign in again keeps its own row.
test("an added account that needs signing in again keeps its own row; built-ins fold into one", async () => {
	const chatgpt = (name: string, signIn: AccountStatus["signIn"], builtIn = false) =>
		AccountStatus.parse({ name, kind: "chatgpt-subscription", signIn, limits: [], checkedAt: "2026-11-24T10:00:00Z", ...(builtIn ? { builtIn } : {}) });
	const builtIns = [
		chatgpt("chatgpt", { state: "not-signed-in", hint: { kind: "command", command: "neuve auth login", account: "chatgpt" } }, true),
		chatgpt("codex", { state: "not-signed-in", hint: { kind: "command", command: "codex login" } }, true),
	];
	const nothingSignedIn = await card(builtIns);
	expect(nothingSignedIn.match(/ChatGPT/g)).toHaveLength(1);
	expect(nothingSignedIn).not.toContain("ChatGPT · ");

	const refused = chatgpt("work", { state: "credential-rejected", hint: { kind: "command", command: "neuve auth login", account: "work" } });
	const cleared = chatgpt("work", { state: "not-signed-in", hint: { kind: "command", command: "neuve auth login", account: "work" } });
	const signedIn = [chatgpt("chatgpt", { state: "signed-in" }, true), chatgpt("codex", { state: "signed-in" }, true)];
	for (const accounts of [[...builtIns, refused], [refused, ...builtIns], [...signedIn, refused], [...signedIn, cleared], [cleared, ...signedIn]]) {
		const text = await card(accounts);
		expect(text.match(/ChatGPT · /g)).toHaveLength(2);
		expect(text).toContain("ChatGPT · work");
		expect(text).toContain("neuve auth login work");
	}
	expect(await card([...signedIn, refused])).toContain("ChatGPT rejected this sign-in");
	expect(await card([...signedIn, cleared])).toContain("Not signed in");

	const builtInRefused = await card([
		chatgpt("chatgpt", { state: "credential-rejected", hint: { kind: "command", command: "neuve auth login", account: "chatgpt" } }, true),
		chatgpt("codex", { state: "signed-in", email: "alex@example.com" }, true),
	]);
	expect(builtInRefused.match(/ChatGPT · /g)).toHaveLength(2);
	expect(builtInRefused).toContain("ChatGPT rejected this sign-in");
	expect(builtInRefused).toContain("neuve auth login chatgpt");
	expect(builtInRefused).toContain("Signed in as alex@example.com");
});

// Why: a sign-in command is how a person gets an account back, so a browser that won't copy it must not go unsaid.
test("a sign-in command the browser won't copy is left selected, and says so", async () => {
	const element = document.body.appendChild(document.createElement("div"));
	const root = createRoot(element);
	await act(async () => root.render(<Accounts accounts={accountFixtures.rejected} />));
	const button = element.querySelector("button")!;
	const command = button.parentElement!.querySelector("[data-slot=value]")!.textContent!;
	await act(async () => button.click());
	expect(element.querySelector("[role=alert]")!.textContent).toBe("Couldn’t copy the command");
	expect(String(document.getSelection())).toBe(command);
	await act(async () => root.unmount());
	element.remove();
});
