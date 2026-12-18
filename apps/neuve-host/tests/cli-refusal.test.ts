import { expect, test } from "bun:test";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { scratch, OWNER } from "../../../packages/channel/tests/helpers";
import { localStorageProfile } from "../../../scripts/pi-storage";

const target = "0000000000000001";
const other = "0000000000000002";
const unknown = "0000000000000003";
const invalidChat = {
	class: "refused",
	reason: "invalid_chat_identity",
	message: "NEUVE_ACE_CHAT is malformed. Expected <channel id>/<chat number>.",
};

async function run(command: readonly [string, ...string[]], chatEnvironment?: string, isolated = false) {
	const root = await scratch();
	const home = join(root, "ace");
	const lanes = join(root, "lanes");
	try {
		await mkdir(home);
		await mkdir(lanes);
		const source = resolve(import.meta.dir, "../../..");
		const profile = await localStorageProfile(source, root);
		await writeFile(join(home, "workspace-runtime.json"), JSON.stringify({
			version: 1, source, profile, settings: join(home, "settings"), keychain: "fixture",
			configuration: {
				home, lanes, user: OWNER, port: 12345,
				worker: [process.execPath], channelScope: "local",
			},
		}));
		for (const [id, name, prefix] of [
			[target, "refusal", "neuve/refusal"],
			[other, "renamed", "neuve/original"],
		] as const) {
			const directory = join(home, "channels", id);
			await mkdir(directory, { recursive: true });
			await writeFile(join(directory, "channel.json"), JSON.stringify({
				version: 2, id, name, owner: OWNER, local: true, prefix, named: true,
				project: source, created: 0, ...(isolated ? { isolated: true } : {}),
			}));
		}
		const preload = command[0] === "review"
			? "../../neuve-cli/tests/fixtures/ace-review-caller.ts"
			: "fixtures/cli-worker-socket.ts";
		const child = Bun.spawn([
			process.execPath, "--no-env-file", "--preload",
			resolve(import.meta.dir, preload),
			resolve(import.meta.dir, "../../neuve-cli/src/ace-cli.ts"),
			...command, "--json",
		], {
			env: {
				...process.env, ACE_HOME: home, ACE_CONFIG_HOME: join(home, "settings"), ACE_USER: "unconfigured",
				NEUVE_WORKSPACE_PROJECT: undefined, NEUVE_ACE_CHAT: chatEnvironment,
			},
			stdin: "ignore", stdout: "pipe", stderr: "pipe",
			timeout: 10_000,
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited, child.stdout.text(), child.stderr.text(),
		]);
		const request = Bun.file(join(home, "author"));
		const author = await request.exists() ? await request.text() : undefined;
		return { code, stdout, stderr, author };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test.each([
	["person", undefined, OWNER],
	["same-channel agent", `${target}/7`, "agent@7"],
	["other-channel agent", `${other}/7`, "agent@original"],
	["unknown-channel agent", `${unknown}/7`, `agent@${unknown}`],
] as const)("ace say sends the %s author through the configured workspace entry", async (_label, chat, author) => {
	expect(await run(["say", "refusal", "Hello"], chat)).toEqual({
		code: 0, stdout: '{"chat":1,"submission":13,"entry":12}\n', stderr: "", author,
	});
}, 20_000);

test.each(["", target, `${target}/abc`])(
	"ace say refuses invalid chat identity %j before writing",
	async (chat) => {
		expect(await run(["say", "refusal", "Hello"], chat)).toEqual({
			code: 1, stdout: "", stderr: `${JSON.stringify({ status: "error", ...invalidChat })}\n`,
			author: undefined,
		});
	},
	20_000,
);

test("ace ls lists channels with a malformed chat identity", async () => {
	expect(await run(["ls"], `${target}/abc`)).toEqual({
		code: 0,
		stdout: expect.stringContaining(`refusal\t${target}\tdormant\tautomatic\t`),
		stderr: "",
		author: undefined,
	});
}, 20_000);

test("the agent access confirmation names this machine only for commands that run here", async () => {
	const command = ["agents", "refusal", "on"] as const;
	expect((await run(command)).stdout).toContain("Teammates can run commands as you on this machine.");
	expect((await run(command, undefined, true)).stdout).toContain("Teammates can run commands with this channel's permissions.");
}, 20_000);

test("ace ask --detach accepts an agent author", async () => {
	expect(await run(["ask", "refusal", "--detach", "Hello"], `${target}/7`)).toEqual({
		code: 0, stdout: '{"chat":1,"submission":14,"entry":13}\n', stderr: "", author: "agent@7",
	});
}, 20_000);

test("ace review keeps its chat for Records caller lookup", async () => {
	const result = await run(["review", "HEAD~1..HEAD"], `${target}/7`);
	expect(result.code, result.stderr).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({
		_tag: "Linked", method: "ancestry", harness: "neuve-pi", sessionId: target, subagentId: "7",
	});
}, 20_000);

test.each([
	["archive", "Archived refusal. Resume it with: ace unarchive refusal\n"],
	["delete", `Deleted refusal. Its lane branches remain in ${resolve(import.meta.dir, "../../..")}.\n`],
] as const)("ace %s sends the agent author when it kills the worker", async (command, stdout) => {
	expect(await run([command, "refusal"], `${target}/7`)).toEqual({
		code: 0, stdout, stderr: "", author: "agent@7",
	});
}, 20_000);

test.each([
	[["answer", "refusal", "--choice", "1", "enter-plan"], "person_required", "Only a person can answer this request."],
	[["rename", "refusal", "renamed"], "owner_required", "Only the owner can rename the channel"],
	[["agents", "refusal", "on"], "owner_required", "Only the owner can change sharing"],
] as const)("ace %j reports the channel refusal with its reason and exit 1", async (command, reason, message) => {
	expect(await run(command, `${target}/7`)).toEqual({
		code: 1, stdout: "",
		stderr: `${JSON.stringify({ status: "error", class: "refused", reason, message })}\n`,
		author: "agent@7",
	});
}, 20_000);
